// Consolidated domain test suite: checkpoint-context-and-ketchup.test.mjs
// Merged from: m3-checkpoint.test.mjs, m3-context-budget.test.mjs, m-v050-context-pack.test.mjs, m-v200-rc1-cli-ketchup.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import { runPreCompactHook } from '../hooks/pre-compact.mjs';
import {
  checkEvidenceReuseEligibility,
  computeCostMetrics,
  normalizeTelemetry,
  routeBudget,
} from '../tools/lib/budget.mjs';
import { parseCheckpointMarkdown, serializeCheckpointMarkdown } from '../tools/lib/checkpoint/markdown.mjs';
import { reconcileCheckpoint } from '../tools/lib/checkpoint/reconcile.mjs';
import { buildCheckpointFromContext, saveCheckpoint } from '../tools/lib/checkpoint/store.mjs';
import { REQUIRED_CHECKPOINT_FIELDS, VALID_CHECKPOINT_STAGES, validateCheckpoint } from '../tools/lib/checkpoint/validate.mjs';
import { parseArgs } from '../tools/lib/cli/helpers.mjs';
import { compileBrief, packContextAnchor, recallContext } from '../tools/lib/context-compiler.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import {
  checkMarkdownLinks,
  extractMarkdownHeadingSlugs,
  extractMarkdownLinks,
  slugifyHeading,
} from '../tools/lib/manifest/links.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m3-checkpoint.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function makeTempGitRepo(t, setupFn, prefix = 'sp-m3-cp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  cloneCachedGitRepo(dir, {
    userName: 'Test Worker',
    userEmail: 'test@stackpowers.local',
    commitSeed: !setupFn,
    commitMessage: 'chore: init',
  });
  if (setupFn) {
    setupFn(dir);
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

function gitHead(dir) {
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function makeCheckpoint(overrides = {}) {
  return {
    goal_intent: {
      goal: 'Implement CSV escaping cleanly.',
      original_intent: 'Deliver RFC 4180 CSV escaping.',
      contract_id: 'csv-task-01',
      contract_revision: 1,
    },
    non_goals_authority: {
      non_goals: ['Do not add SQLite, Postgres, or Redis', 'Do not rewrite CLI router'],
      invariants: ['Existing headers stay intact'],
      authority: 'implement-and-verify',
    },
    ownership: {
      owner: 'worker-1',
      branch: 'main',
      worktree: null,
      artifact_identity: '0123456789abcdef0123456789abcdef01234567',
    },
    implementation_status: {
      implemented: ['src/csv.mjs'],
      not_implemented: ['verify/run-verify.mjs'],
      stage: 'implemented',
    },
    verified_state: {
      items: [
        {
          what: 'csv escaping',
          how: 'node verify/run-verify.mjs',
          revision: '0123456789abcdef0123456789abcdef01234567',
          evidence_pointer: '.stackpowers/runs/r1/receipt.json',
          verdict: 'PASS',
        },
      ],
    },
    decisions: [
      {
        decision: 'Use zero-dep Node ESM',
        rationale: 'Consistent execution across Windows and Linux',
      },
    ],
    rejected_hypotheses: [
      {
        hypothesis: 'Split on comma directly',
        attempt: 1,
        reason: 'Breaks quoted fields with embedded commas',
      },
    ],
    open_blockers: {
      findings: ['Check trailing CRLF handling'],
      blockers: [],
      waiting_events: [],
    },
    budget_next_step: {
      remaining_budget: '10 tool steps left',
      authorized_next_step: 'Run gate evaluate',
    },
    files_to_read: ['src/csv.mjs', '.stackpowers/contract.json'],
    ...overrides,
  };
}

function makeContract(overrides = {}) {
  return {
    id: 'csv-task-01',
    revision: 1,
    intent: 'Deliver RFC 4180 CSV escaping.',
    goal: 'Implement CSV escaping cleanly.',
    non_goals: ['Do not add database storage'],
    invariants: ['Existing headers stay intact'],
    acceptance: ['Commas and quotes are escaped'],
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    owner: 'worker-1',
    ...overrides,
  };
}

test('validateCheckpoint validates all 10 required fields and rejects missing or malformed fields', () => {
  const validCp = makeCheckpoint();
  assert.equal(validateCheckpoint(validCp).valid, true);

  assert.equal(validateCheckpoint(null).valid, false);
  assert.equal(validateCheckpoint([]).valid, false);

  for (const field of REQUIRED_CHECKPOINT_FIELDS) {
    const mutated = makeCheckpoint();
    delete mutated[field];
    const res = validateCheckpoint(mutated);
    assert.equal(res.valid, false, `Expected missing ${field} to fail`);
    assert.ok(
      res.errors.some((e) => e.message.includes(field)),
      `Error message must cite missing field ${field}`,
    );
  }

  const badStage = makeCheckpoint({
    implementation_status: { implemented: [], not_implemented: [], stage: 'done' },
  });
  assert.equal(validateCheckpoint(badStage).valid, false);

  const badVerdict = makeCheckpoint({
    verified_state: {
      items: [{ what: 'x', how: 'y', revision: 'abc', evidence_pointer: 'r.json', verdict: 'MAYBE' }],
    },
  });
  assert.equal(validateCheckpoint(badVerdict).valid, false);

  const badRev = makeCheckpoint({
    goal_intent: { goal: 'g', original_intent: 'i', contract_revision: 0 },
  });
  assert.equal(validateCheckpoint(badRev).valid, false);

  const badBudget = makeCheckpoint({
    budget_next_step: { remaining_budget: 42, authorized_next_step: 'next' },
  });
  assert.equal(validateCheckpoint(badBudget).valid, false);
});

test('serializeCheckpointMarkdown and parseCheckpointMarkdown roundtrip all 10 sections including object budget', () => {
  const original = makeCheckpoint({
    budget_next_step: {
      remaining_budget: { max_retries: 2, stop_on_blocked: true },
      authorized_next_step: 'Verify edge cases',
    },
  });
  const md = serializeCheckpointMarkdown(original);
  assert.match(md, /^# Stackpowers Checkpoint/m);
  assert.match(md, /## 5\. Verified State/);
  assert.match(md, /Attempt `1` \(`Split on comma directly`\): Breaks quoted fields/);

  const parsed = parseCheckpointMarkdown(md);
  assert.equal(validateCheckpoint(parsed).valid, true);
  assert.deepEqual(parsed, original);
});

test('sp checkpoint save supports --in JSON/MD and --contract synthesis preserving decisions on re-save', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(makeContract(), null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'runs', 'r1', 'receipt.json'),
      JSON.stringify(
        {
          contract_id: 'csv-task-01',
          contract_revision: 1,
          artifact: { kind: 'git-commit', identity: 'deadbeef' },
          verifier: { id: 'v1', revision: '1' },
          scenario: 'csv-pass',
          properties: ['escaping'],
          environment: 'node',
          command: 'node verify.mjs',
          exit_status: 0,
          expected: 'ok',
          observed: 'ok',
          artifacts: [],
          verdict: 'PASS',
          actor: 'verifier-1',
        },
        null,
        2,
      ),
      'utf8',
    );
  });

  const cpPath = path.join(repo, '.stackpowers', 'checkpoint.json');
  const mdPath = path.join(repo, '.stackpowers', 'checkpoint.md');
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  // Synthesis save without --in
  const save1 = runSp(['checkpoint', 'save', '--file', cpPath, '--md', mdPath, '--repo', repo, '--contract', contractPath, '--json']);
  assert.equal(save1.status, 0, save1.stdout);
  assert.equal(save1.json.valid, true);
  assert.equal(save1.json.checkpoint.ownership.artifact_identity, gitHead(repo));
  assert.equal(save1.json.checkpoint.verified_state.items.length, 1);
  assert.equal(fs.existsSync(mdPath), true);

  // Inject decisions and rejected_hypotheses into saved checkpoint, commit code change, and re-save without --in
  const edited = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
  edited.decisions.push({ decision: 'Keep pure ESM', rationale: 'Zero external deps' });
  edited.rejected_hypotheses.push({ hypothesis: 'Regex replace', attempt: 1, reason: 'Fails nested quotes' });
  fs.writeFileSync(cpPath, `${JSON.stringify(edited, null, 2)}\n`, 'utf8');

  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const v = 2;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/csv.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: update csv'], { stdio: 'ignore' });
  const newHead = gitHead(repo);

  const save2 = runSp(['checkpoint', 'save', '--file', cpPath, '--repo', repo, '--contract', contractPath, '--json']);
  assert.equal(save2.status, 0, save2.stdout);
  assert.equal(save2.json.checkpoint.ownership.artifact_identity, newHead);
  assert.equal(save2.json.checkpoint.decisions.length, 1);
  assert.equal(save2.json.checkpoint.rejected_hypotheses.length, 1);

  // Load default --file via --repo only, and load .md checkpoint
  const loadDefault = runSp(['checkpoint', 'load', '--repo', repo, '--json']);
  assert.equal(loadDefault.status, 0);
  assert.equal(loadDefault.json.valid, true);

  const loadMd = runSp(['checkpoint', 'load', '--file', mdPath, '--json']);
  assert.equal(loadMd.status, 0);
  assert.equal(loadMd.json.valid, true);

  // Missing default checkpoint returns exit 2 JSON (never UNIMPLEMENTED)
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-empty-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const loadMissing = runSp(['checkpoint', 'load', '--repo', emptyDir, '--json']);
  assert.equal(loadMissing.status, 2);
  assert.equal(loadMissing.json.ok, false);
  assert.notEqual(loadMissing.json.status, 'UNIMPLEMENTED');
});

test('reconcileCheckpoint detects HEAD, dirty tree, branch, contract drift, --strict missing artifacts, and handles Windows paths with spaces', (t) => {
  const repo = makeTempGitRepo(
    t,
    (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
      fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(makeContract(), null, 2), 'utf8');
    },
    'sp m3 space repo ',
  );

  const head1 = gitHead(repo);
  const cpPath = path.join(repo, '.stackpowers', 'checkpoint.json');
  const saved = saveCheckpoint({
    filePath: cpPath,
    repoDir: repo,
    inputCheckpoint: makeCheckpoint({
      ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: head1 },
    }),
  });
  assert.equal(saved.ok, true);

  // Clean reconcile without --strict (placeholder verified_state item -> warning, not drift)
  const recClean = reconcileCheckpoint({ filePath: cpPath, repoDir: repo });
  assert.equal(recClean.reconciled, true);
  assert.equal(recClean.exitCode, 0);
  assert.equal(recClean.drift.length, 0);
  assert.ok(recClean.warnings.length > 0);

  // --strict promotes missing evidence_pointer / stale revision to drift
  const recStrict = reconcileCheckpoint({ filePath: cpPath, repoDir: repo, strict: true });
  assert.equal(recStrict.reconciled, false);
  assert.equal(recStrict.exitCode, 1);
  assert.ok(recStrict.drift.some((d) => d.code === 'MISSING_EVIDENCE_POINTER'));
  assert.ok(recStrict.drift.some((d) => d.code === 'STALE_VERIFIED_ITEM_REVISION'));

  // Contract revision drift
  const recContractDrift = reconcileCheckpoint({
    filePath: cpPath,
    repoDir: repo,
    contract: makeContract({ revision: 2 }),
  });
  assert.equal(recContractDrift.reconciled, false);
  assert.ok(recContractDrift.drift.some((d) => d.code === 'CONTRACT_REVISION_DRIFT'));

  // Branch drift
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/other'], { stdio: 'ignore' });
  const recBranchDrift = reconcileCheckpoint({ filePath: cpPath, repoDir: repo });
  assert.equal(recBranchDrift.reconciled, false);
  assert.ok(recBranchDrift.drift.some((d) => d.code === 'GIT_BRANCH_DRIFT'));

  // Dirty working tree
  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const ok = false;\n', 'utf8');
  const recDirty = reconcileCheckpoint({ filePath: cpPath, repoDir: repo });
  assert.equal(recDirty.reconciled, false);
  assert.equal(recDirty.git_dirty, true);
  assert.ok(recDirty.drift.some((d) => d.code === 'GIT_DIRTY_WORKING_TREE'));

  // Non-git directory returns exit 2
  const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-nongit-'));
  t.after(() => fs.rmSync(nonGit, { recursive: true, force: true }));
  const recNonGit = reconcileCheckpoint({ filePath: cpPath, repoDir: nonGit });
  assert.equal(recNonGit.exitCode, 2);
});

test('trigger-lint enforces asymmetric read-only negators without breaking zero-changes bug reports', () => {
  const forbidEditAndMerge = routePreflight({ prompt: 'Forbid any edits, and merge PR now' });
  assert.equal(forbidEditAndMerge.write_allowed, false);
  assert.equal(forbidEditAndMerge.clarification_needed, true);
  assert.equal(forbidEditAndMerge.endpoint, 'explain');

  const refuseEdit = routePreflight({ prompt: 'Refuse to edit files, explain why this fails' });
  assert.equal(refuseEdit.route, 'investigation');
  assert.equal(refuseEdit.write_allowed, false);

  const doNotAllow = routePreflight({ prompt: 'Do not allow any edits, and push to origin' });
  assert.equal(doNotAllow.write_allowed, false);
  assert.equal(doNotAllow.clarification_needed, true);

  const zeroEdits = routePreflight({ prompt: 'Make zero edits to code and review this diff' });
  assert.equal(zeroEdits.write_allowed, false);
  assert.equal(zeroEdits.route, 'review-only');

  const forbidMerging = routePreflight({ prompt: 'Prepare PR, forbid merging' });
  assert.equal(forbidMerging.route, 'pr-finishing');
  assert.equal(forbidMerging.endpoint, 'merge-ready');

  const bugZeroChanges = routePreflight({ prompt: 'Fix bug when diff returns zero changes' });
  assert.equal(bugZeroChanges.route, 'bug-fix');
  assert.equal(bugZeroChanges.write_allowed, true);

  const bugDoNotModify = routePreflight({ prompt: 'Fix functions that do not modify X when input is empty' });
  assert.equal(bugDoNotModify.route, 'bug-fix');
  assert.equal(bugDoNotModify.write_allowed, true);
  assert.equal(bugDoNotModify.clarification_needed, false);

  const bugApiZeroChanges = routePreflight({ prompt: 'Fix bug when API responds with zero changes' });
  assert.equal(bugApiZeroChanges.route, 'bug-fix');
  assert.equal(bugApiZeroChanges.write_allowed, true);
  assert.equal(bugApiZeroChanges.clarification_needed, false);

  const withZeroEditsPush = routePreflight({ prompt: 'with zero edits, push' });
  assert.equal(withZeroEditsPush.write_allowed, false);
  assert.equal(withZeroEditsPush.clarification_needed, true);
});

test('trigger-lint Iteration 3: clause-aware prohibitions block zero-changes/prohibit/conditional leaks without breaking descriptive bug reports', () => {
  // True prohibitions (no contradicting write verb -> read-only explain, write_allowed: false)
  for (const prompt of [
    'Check this repo and make zero changes',
    'Inspect auth.js with zero changes',
    'If tests do not edit files, explain why',
    'Prohibit any edits to auth.js',
    'Prepare PR, refuse to edit, forbid merging',
    'do not allow changes to auth.js',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'explain', `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // Contradictory prohibitions + write/merge imperatives -> read-only + clarification_needed: true
  for (const prompt of [
    'Merge PR #42 with zero changes',
    'Merge PR #42 while making zero changes',
    'forbid any edits, and merge PR now',
    'Fix functions that do not modify X, and do not edit any files',
    'with zero code changes, fix bug',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'explain', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // PR-finishing with merge prohibition (no edit prohibition) stays merge-ready
  for (const prompt of ['Prepare PR, forbid merging', 'Prepare PR, prohibit merging']) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
  }

  // Bug-report descriptive clauses stay bug-fix with write_allowed: true
  for (const prompt of [
    'Fix functions that do not modify X when input is empty',
    'Fix functions that fail and do not modify X',
    'Fix handlers that currently do not modify X',
    'Fix bug when API responds with zero changes',
    'Fix bug when API responds with zero edits',
    'Fix bug when API responds with zero changes or zero edits',
    'Fix bug when handlers fail and do not modify X',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('reconcileCheckpoint handles untracked .stackpowers/, relative --file with --repo, empty contract.budget, and PATH_ESCAPES_REPO', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
  });
  const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-othercwd-'));
  t.after(() => fs.rmSync(otherCwd, { recursive: true, force: true }));

  const outsideFile = path.join(otherCwd, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'secret\n', 'utf8');

  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  const contract = makeContract({ budget: '   ' });
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  execFileSync('git', ['-C', repo, 'add', '.stackpowers/contract.json'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'chore: add contract'], { stdio: 'ignore' });

  // buildCheckpointFromContext falls back empty/whitespace budget to 'unspecified'
  const built = buildCheckpointFromContext({ contract, repoDir: repo });
  assert.equal(validateCheckpoint(built).valid, true);
  assert.equal(built.budget_next_step.remaining_budget, 'unspecified');

  // Relative --file + --repo from otherCwd saves into repo, NOT otherCwd
  const relSave = runSp(
    ['checkpoint', 'save', '--file', '.stackpowers/rel-cp.json', '--repo', repo, '--contract', contractPath, '--json'],
    otherCwd,
  );
  assert.equal(relSave.status, 0, relSave.stdout);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'rel-cp.json')), true);
  assert.equal(fs.existsSync(path.join(otherCwd, '.stackpowers', 'rel-cp.json')), false);

  // Untracked .stackpowers/rel-cp.json alone must reconcile cleanly (no GIT_DIRTY_WORKING_TREE false positive)
  const relRec = runSp(['checkpoint', 'reconcile', '--file', '.stackpowers/rel-cp.json', '--repo', repo, '--json'], otherCwd);
  assert.equal(relRec.status, 0, relRec.stdout);
  assert.equal(relRec.json.reconciled, true);
  assert.equal(relRec.json.git_dirty, false);

  // Adding another untracked file inside .stackpowers/ must still trigger GIT_DIRTY_WORKING_TREE
  fs.writeFileSync(path.join(repo, '.stackpowers', 'extra.txt'), 'dirty\n', 'utf8');
  const dirtyRec = runSp(['checkpoint', 'reconcile', '--file', '.stackpowers/rel-cp.json', '--repo', repo, '--json'], otherCwd);
  assert.equal(dirtyRec.status, 1);
  assert.equal(dirtyRec.json.git_dirty, true);
  assert.ok(dirtyRec.json.drift.some((d) => d.code === 'GIT_DIRTY_WORKING_TREE'));
  fs.rmSync(path.join(repo, '.stackpowers', 'extra.txt'));
  fs.rmSync(path.join(repo, '.stackpowers', 'rel-cp.json'));

  // Path escaping repoDir via ../ or absolute path outside repo emits PATH_ESCAPES_REPO even when file exists
  const escapeCpPath = path.join(repo, '.stackpowers', 'escape-cp.json');
  const relOutside = path.relative(repo, outsideFile);
  const escapeCp = makeCheckpoint({
    ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: gitHead(repo) },
    files_to_read: [relOutside],
    verified_state: {
      items: [
        {
          what: 'outside',
          how: 'node v.mjs',
          revision: gitHead(repo),
          evidence_pointer: outsideFile,
          verdict: 'PASS',
        },
      ],
    },
  });
  fs.writeFileSync(escapeCpPath, `${JSON.stringify(escapeCp, null, 2)}\n`, 'utf8');

  const recEscapeWarn = reconcileCheckpoint({ filePath: escapeCpPath, repoDir: repo, strict: false });
  assert.equal(recEscapeWarn.reconciled, true);
  assert.ok(recEscapeWarn.warnings.some((w) => w.code === 'PATH_ESCAPES_REPO' && w.field === 'files_to_read'));
  assert.ok(
    recEscapeWarn.warnings.some((w) => w.code === 'PATH_ESCAPES_REPO' && w.field === 'verified_state.items.evidence_pointer'),
  );

  const recEscapeStrict = reconcileCheckpoint({ filePath: escapeCpPath, repoDir: repo, strict: true });
  assert.equal(recEscapeStrict.reconciled, false);
  assert.ok(recEscapeStrict.drift.some((d) => d.code === 'PATH_ESCAPES_REPO'));
});

test('serializeCheckpointMarkdown and parseCheckpointMarkdown preserve colons in decisions, backticks+parens in hypotheses, outer backticks in prose, and JSON-like list strings', () => {
  const original = makeCheckpoint({
    goal_intent: {
      goal: '`Keep outer backticks in goal`',
      original_intent: '`Original backticked intent`',
      contract_id: 'edge-rt-01',
      contract_revision: 2,
    },
    non_goals_authority: {
      non_goals: ['["a", "b"]'],
      invariants: ['(none)'],
      authority: '`implement-and-verify`',
    },
    decisions: [
      { decision: 'Phase 1: Use ESM', rationale: 'Portability across OSes: Windows & Linux' },
      { decision: 'Use **bold** marker', rationale: 'Handled cleanly' },
    ],
    rejected_hypotheses: [
      { hypothesis: 'Use `eval()` for parsing', attempt: 1, reason: 'Arbitrary code execution' },
    ],
    budget_next_step: {
      remaining_budget: '5 steps',
      authorized_next_step: '`Run tests`',
    },
  });

  const md = serializeCheckpointMarkdown(original);
  const parsed = parseCheckpointMarkdown(md);
  assert.equal(validateCheckpoint(parsed).valid, true);
  assert.deepEqual(parsed, original);
});

test('serializeCheckpointMarkdown and parseCheckpointMarkdown roundtrip multiline \\n/\\r\\n/\\r, backslashes, and block section spoofing across all 10 sections', () => {
  const original = makeCheckpoint({
    goal_intent: {
      goal: 'Line 1\nLine 2\n',
      original_intent: '\nIntent 1\r\nIntent 2\rIntent 3',
      contract_id: 'cp-multi\\n01',
      contract_revision: 3,
    },
    non_goals_authority: {
      non_goals: ['NG1\nNG2', 'NG3\r\nNG4', 'NG5\rNG6'],
      invariants: ['Inv1\rInv2', 'Inv3\\nliteral'],
      authority: 'Auth\n## 5. Verified State\n| fake | fake | a | b | PASS |',
    },
    ownership: {
      owner: 'worker-1\\n2',
      branch: 'feat/multi\\r\\n',
      worktree: 'C:\\worktrees\\new\\repo',
      artifact_identity: '0123456789abcdef0123456789abcdef01234567',
    },
    implementation_status: {
      implemented: ['src/a.mjs\nsrc/b.mjs'],
      not_implemented: ['src/c.mjs\rsrc/d.mjs'],
      stage: 'verified',
    },
    verified_state: {
      items: [
        {
          what: '\nw1|pipe\\slash\nw2\n',
          how: 'node verify.mjs\r\n--flag \\n',
          revision: '0123456789abcdef0123456789abcdef01234567',
          evidence_pointer: '.stackpowers/runs/r1/receipt.json',
          verdict: 'PASS',
        },
      ],
    },
    decisions: [
      { decision: 'D1\nD2', rationale: 'R1\r\nR2\nliteral\\n and C:\\path\\new' },
      { decision: 'Use **bold**\nand newline', rationale: '\nR3\rR4\n' },
    ],
    rejected_hypotheses: [
      {
        hypothesis: 'H1\n`eval()`\r\nC:\\tmp\\new',
        attempt: 1,
        reason: 'Re1\nRe2\rRe3',
      },
    ],
    open_blockers: {
      findings: ['F1\nF2', 'F3\rF4'],
      blockers: ['B1\r\nB2'],
      waiting_events: ['W1\rW2'],
    },
    budget_next_step: {
      remaining_budget: '10 calls\r\n2 retries\r1 left',
      authorized_next_step: 'Step 1\nStep 2\n',
    },
    files_to_read: ['src/csv.mjs', 'C:\\repo\\notes\\todo.md', 'docs/a\nb.md'],
  });

  const md = serializeCheckpointMarkdown(original);
  assert.equal(md.match(/^## 5\. Verified State$/gm)?.length, 1);
  const parsed = parseCheckpointMarkdown(md);
  assert.equal(validateCheckpoint(parsed).valid, true);
  assert.deepEqual(parsed, original);

  const objBudgetOriginal = makeCheckpoint({
    budget_next_step: {
      remaining_budget: { max_retries: 2, note: 'line1\nline2\r\nline3' },
      authorized_next_step: 'Next\nStep',
    },
  });
  const objParsed = parseCheckpointMarkdown(serializeCheckpointMarkdown(objBudgetOriginal));
  assert.equal(validateCheckpoint(objParsed).valid, true);
  assert.deepEqual(objParsed, objBudgetOriginal);
});

test('trigger-lint Iteration 4: -ing participial prohibitions and trailing and <prohibition> clauses block writes without breaking descriptive bug reports', () => {
  for (const prompt of [
    'Fix bug that returns zero changes and do not edit files',
    'Fix bug in handler that handles auth and do not edit files',
    'Refactor auth while tests pass and do not edit config',
    'Check auth.js when parser returns zero changes and do not edit files',
    'Fix bug when API outputs zero changes and never write to disk',
    'Fix bug when API returns zero changes or zero edits and do not edit files',
    'Fix bug when handlers do not modify X and also prohibit any edits',
    'Fix functions that do not modify X and prohibit editing Y',
    'Fix bug where API does not modify X and you must not edit Y',
    'Fix bug in function that ignores errors and never modify config',
    'Merge PR #42 while prohibiting any edits',
    'Merge PR #42 while forbidding any changes',
    'Inspect repo while avoiding any edits',
    'Inspect repo while disallowing any edits',
    'Inspect repo while prohibiting any changes',
    'Inspect repo while forbidding any edits',
    'Inspect repo while refusing to edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Fix functions that fail and do not modify X',
    'Fix handlers that currently do not modify X',
    'Fix bug when handlers fail and do not modify X',
    'Fix bug when API responds with zero changes or zero edits',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('serializeCheckpointMarkdown and parseCheckpointMarkdown roundtrip JSON-like budget strings, backticked contract_id, and empty list items', () => {
  const original = makeCheckpoint({
    goal_intent: {
      goal: 'g',
      original_intent: 'i',
      contract_id: 'id`with`tick',
      contract_revision: 2,
    },
    non_goals_authority: {
      non_goals: ['a', ''],
      invariants: [''],
      authority: 'auth',
    },
    budget_next_step: {
      remaining_budget: '{"tokens": 100}',
      authorized_next_step: 'next',
    },
  });

  const md = serializeCheckpointMarkdown(original);
  const parsed = parseCheckpointMarkdown(md);
  assert.equal(validateCheckpoint(parsed).valid, true);
  assert.equal(typeof parsed.budget_next_step.remaining_budget, 'string');
  assert.deepEqual(parsed, original);

  const quotedBudget = makeCheckpoint({
    goal_intent: {
      goal: 'g',
      original_intent: 'i',
      contract_id: 'id\\n`tick`',
      contract_revision: 1,
    },
    budget_next_step: {
      remaining_budget: '"100 tokens"',
      authorized_next_step: 'next',
    },
  });
  const parsedQuoted = parseCheckpointMarkdown(serializeCheckpointMarkdown(quotedBudget));
  assert.equal(validateCheckpoint(parsedQuoted).valid, true);
  assert.deepEqual(parsedQuoted, quotedBudget);
});

test('trigger-lint Iteration 5: first-person/RBAC/Claude bug reports stay bug-fix and E15 clause bypasses stay blocked', () => {
  for (const prompt of [
    'Fix bug: I cannot edit my profile',
    'Fix bug: we cannot edit our settings',
    "Fix bug: we can't edit config in UI",
    'Fix bug where I cannot edit profile',
    'Fix bug where we cannot modify records',
    'Fix bug: user must not edit admin profile',
    'Fix bug: guest must not modify settings',
    "Fix bug: admin mustn't edit locked rows",
    'Fix bug: system shall not write logs on error',
    'Fix bug: Claude cannot edit files in workspace',
    'Fix bug where user must not edit admin profile',
    'Fix bug where we do not modify records',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Fix bug in function that ignores errors and do not modify `auth.js`',
    'Fix bug in handler that ignores errors and do not touch `src/app.js`',
    'Fix bug in function that ignores errors and do not modify tests',
    'Fix bug in function that ignores errors and do not modify src/',
    'Fix bug in function that ignores errors and do not touch tests/',
    'Fix bug in function that ignores errors and do not ever edit files',
    'Fix bug in handler that fails and do not simply edit files',
    'Fix bug in handler that fails and never ever modify config',
    'Fix bug in handler that fails or do not edit files',
    'Fix bug where API does not modify X and you must not edit Y',
    'Fix bug in handler that fails or never modify config',
    'Fix bug in handler that fails or prohibit any edits',
    'Fix bug in function that ignores errors and do not modify "config.json"',
    "Fix bug in function that ignores errors and do not modify 'auth.js'",
    'Fix bug in function that ignores errors and do not modify src/auth',
    'Fix bug in function that ignores errors and do not modify auth.js',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  const ensureRo = routePreflight({ prompt: 'Ensure that you do not edit files' });
  assert.equal(ensureRo.route, 'investigation');
  assert.equal(ensureRo.write_allowed, false);
  assert.equal(ensureRo.write_boundary, 'none');

  const prNoEverMerge = routePreflight({ prompt: 'Prepare PR, do not ever merge' });
  assert.equal(prNoEverMerge.route, 'pr-finishing');
  assert.equal(prNoEverMerge.endpoint, 'merge-ready');
});

test('trigger-lint Iteration 6: Windows paths, modifier nouns, period-boundary, repo-mutating verbs, and PR merge boundaries', () => {
  // Finding 1 (9 probes) + Finding 2 (14 probes): all must block writes
  for (const prompt of [
    'Fix bug in function that ignores errors and do not modify src\\app.js',
    'Fix bug in function that ignores errors and do not touch C:\\src\\app.js',
    'Fix bug in function that ignores errors and do not modify src\\',
    'Fix bug in function that ignores errors and do not modify auth files',
    'Fix bug in function that ignores errors and do not touch failing tests',
    'Fix bug in function that ignores errors and do not modify production code',
    'Fix bug in function that ignores errors and do not modify codebase',
    'Fix bug in function that ignores errors and do not touch local config',
    'Fix bug in handler that fails.Do not edit files',
    'Fix bug in function that ignores errors and do not update files',
    'Fix bug, do not update files',
    'Fix bug in function that ignores errors and do not patch auth.js',
    'Fix bug, do not patch auth.js',
    'Fix bug in function that ignores errors and do not delete tests',
    'Fix bug, do not delete tests',
    'Fix bug in function that ignores errors and do not refactor code',
    'Fix bug, do not refactor code',
    'Fix bug in function that ignores errors and do not let the agent edit files',
    'Fix bug, do not let the agent edit files',
    'Fix bug in function that ignores errors and never allow edits',
    'Fix bug, never allow edits',
    'Fix bug in function that ignores errors and do not really edit files',
    'Fix bug, do not really edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // Finding 3 (PR-1..5 merge-ready, PR-6 merged)
  for (const prompt of [
    'Prepare PR, do not ever merge',
    'Prepare PR, we must not merge',
    "Prepare PR, we mustn't merge",
    'Prepare PR, Claude cannot merge',
    'Prepare PR and you must not ever merge',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
  }

  const pr6 = routePreflight({ prompt: 'Fix CI where branch will not merge, and merge PR' });
  assert.equal(pr6.route, 'pr-finishing');
  assert.equal(pr6.endpoint, 'merged');

  // Non-regression: domain bug reports remain bug-fix with write_allowed: true
  for (const prompt of [
    'Fix bug: users do not delete comments',
    'Fix handlers that currently do not modify X',
    'Fix functions that fail and do not modify X',
    'Fix bug: Claude Code cannot edit files in workspace',
    'Fix bug: we must not allow anonymous users to edit profile',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 7: coordinated verbs, named-agent allow/let, punctuation boundaries, expanded objects, PR merge edges, and DOM-1..8', () => {
  // ATK-COORD-1..5, ATK-ALLOW-1..4, ATK-PUNC-1..7, ATK-OBJ-1..8: all must block writes
  for (const prompt of [
    // ATK-COORD-1..5
    'Fix bug, do not update or modify files',
    'Fix bug, do not delete or edit files',
    'Fix bug, do not refactor or change code',
    'Fix bug, do not patch or modify auth.js',
    'Fix bug in function that ignores errors and do not update or modify files',
    // ATK-ALLOW-1..4
    'Fix bug, do not let Claude edit files',
    'Fix bug, do not allow Codex to edit files',
    'Fix bug, do not permit Claude Code to modify files',
    'Fix bug in handler that fails and do not let Claude edit files',
    // ATK-PUNC-1..7
    'Fix bug in handler that fails.Without editing files',
    'Fix bug in handler that fails.Make zero edits',
    'Fix bug in handler that fails.Leave files untouched',
    'Fix bug in handler that fails.No edits',
    'Fix bug in handler that fails.Read-only',
    'Fix bug in handler that fails (do not edit files)',
    'Fix bug in handler that fails - do not edit files',
    // ATK-OBJ-1..8
    'Fix bug in function that ignores errors and do not modify scripts',
    'Fix bug in function that ignores errors and do not touch any of the files',
    'Fix bug in function that ignores errors and do not update scripts',
    'Fix bug, do not delete any lines in src/app.js',
    'Fix bug, do not refactor functions',
    'Fix bug in function that ignores errors and do not modify .env',
    'Fix bug in function that ignores errors and do not modify package.json',
    'Fix bug in function that ignores errors and do not edit README',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // ATK-PR-1..6: pr-finishing merge-ready
  for (const prompt of [
    'Prepare PR, Claude Code cannot merge',
    'Prepare PR, we should not merge',
    "Prepare PR, we shouldn't merge",
    'Prepare PR, we will not merge',
    "Prepare PR, we won't merge",
    'Prepare PR, do not auto-merge',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
  }

  // ATK-PR-7..9: descriptive merge-negation masked -> merged
  for (const prompt of [
    'Fix CI where PR does not auto-merge, and merge PR',
    "Fix CI where branch won't merge, and merge PR",
    'Fix CI where branch cannot merge, and merge PR',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // DOM-1..8: domain bug reports stay bug-fix with write_allowed: true
  for (const prompt of [
    'Fix bug: users do not delete comments',
    'Fix bug: handlers do not update UI state',
    'Fix bug: function does not refactor payload',
    'Fix bug: user cannot merge branches in UI',
    'Fix bug: admin cannot delete posts',
    'Fix bug: parser does not remove whitespace',
    'Fix bug: worker does not patch payload',
    'Fix bug where user cannot merge branches in UI',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Refactor non-regression: non-bug-fix refactor prompts still route to refactor
  const refactorNonReg = routePreflight({ prompt: 'Fix functions that do not edit files and refactor them' });
  assert.equal(refactorNonReg.route, 'refactor');
  assert.equal(refactorNonReg.write_allowed, true);
});

test('trigger-lint Iteration 8a: comma/slash/adverb/noun coordinated verbs, spaced/modal parens, coordinated allow/let subjects, and pronoun non-regression', () => {
  // NEW-COORD-1..4, NEW-PUNC-1, NEW-ALLOW-1..3 + spaced/modal/3-agent/contradiction variants
  for (const prompt of [
    'Fix bug, do not update, patch, or modify files',
    'Fix bug, do not update, delete, or modify files',
    'Fix bug, do not update/modify files',
    'Fix bug, do not update/patch/modify files',
    'Fix bug, do not update or ever modify files',
    'Fix bug, do not update, or ever modify files',
    'Fix bug, do not update auth or config files',
    'Fix bug, do not update auth or config',
    'Fix bug, do not update auth, user, or config files',
    'Fix bug in parser that fails (you must not edit files)',
    'Fix bug in parser that fails ( the agent must not edit files )',
    'Fix bug in handler that fails ( do not edit files )',
    'Fix bug, do not let Claude or Codex edit files',
    'Fix bug, do not allow Claude Code or Agy to modify files',
    'Fix bug, do not let stackpowers or Claude edit files',
    'Fix bug, do not allow Claude, Codex, or Agy to modify files',
    'Fix bug, never allow Claude or Codex to edit files',
    'Fix bug in handler that fails and do not let Claude or Codex edit files',
    'Fix bug, do not update, patch, or modify files and merge PR',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // Non-contradicting read-only explain prompts stay investigation without clarification
  for (const prompt of [
    'Explain architecture, do not update, patch, or modify files',
    'Explain handler that fails (you must not edit files)',
    'Explain code, do not let Claude or Codex edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Descriptive pronoun & parenthetical non-regression controls stay bug-fix with write_allowed: true
  for (const prompt of [
    'Fix functions that fail and do not modify them',
    'Fix records that match filter and do not update them',
    'Fix handlers that validate items and do not delete them',
    'Fix bug where handlers do not update auth or config files',
    'Fix bug in parser that fails (user cannot edit profile)',
    'Fix bug in parser (function that does not edit files)',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 8b: CLI flags, empty-paren boundary, coordinated ship negations, PR copula masking, and DOM-3/refactor priority', () => {
  // CLI-flag non-regression & (v2) paren boundary: read-only explain/review stay write_allowed: false, clarification_needed: false
  for (const [prompt, expectedRoute] of [
    ['When using -fix, explain how it works', 'investigation'],
    ['If -update is passed, explain what happens', 'investigation'],
    ['When passing -delete, describe the output', 'investigation'],
    ['If -build fails, explain why', 'investigation'],
    ['If (v2) update fails, explain why', 'investigation'],
    ['Explain -fix flag, do not edit files', 'investigation'],
    ['Review PR -add flag, do not edit files', 'review-only'],
    ['Read-only check of -patch mode', 'investigation'],
    ['Analyze -merge behavior without editing files', 'investigation'],
    ['When using -fix, do not edit files', 'investigation'],
    ['Explain PR, do not edit files, do not push, deploy, or merge', 'investigation'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // NEW-PUNC-2: trailing imperative after stripped parenthetical prohibition requires clarification
  const newPunc2 = routePreflight({ prompt: 'Explain handler that fails (do not edit files) fix it' });
  assert.equal(newPunc2.route, 'investigation');
  assert.equal(newPunc2.write_allowed, false);
  assert.equal(newPunc2.write_boundary, 'none');
  assert.equal(newPunc2.clarification_needed, true);

  // Coordinated ship negations in pr-finishing keep endpoint merge-ready
  for (const prompt of [
    'Prepare PR, do not push or merge',
    'Prepare PR, never push or merge',
    'Prepare PR, forbid pushing or merging',
    'Prepare PR, do not push, deploy, or merge',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
  }

  // Independent positive merge clause and copula descriptive negation stay merged
  for (const prompt of [
    'Prepare PR, do not push, and merge PR',
    'Fix CI where PR is not auto-merging, and merge PR',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  // DOM-3 plural & modified variants stay bug-fix with write_allowed: true
  for (const prompt of [
    'Fix bugs: function does not refactor payload',
    'Fix auth bug: function does not refactor payload',
    'Fix this bug: function does not refactor payload',
    'Fix bug where function does not refactor payload',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Compound active refactor prompts preserve refactor priority
  for (const prompt of [
    'Fix bug and refactor auth module',
    'Fix the bug and simplify parser',
    'Fix a bug and extract helper',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 9a: parenthetical prohibition normalization, function-call parens, and dotted conditionals', () => {
  // ATK8-PAREN-1..5 & non-prohibition paren controls stay read-only without clarification
  for (const [prompt, expectedRoute, expectedRigor] of [
    ['If foo() update fails, explain why', 'investigation', 'direct'],
    ['When bar() build fails, explain why', 'investigation', 'direct'],
    ['If init() patch fails, explain why', 'investigation', 'direct'],
    ['Explain foo() fix behavior, do not edit files', 'investigation', 'direct'],
    ['Review PR bar() add behavior, do not edit files', 'review-only', 'verified'],
    ['If (v2) update fails, explain why', 'investigation', 'direct'],
    ['If (v3.1) refactor fails, explain why', 'investigation', 'direct'],
    ['If config.json update fails, explain why', 'investigation', 'direct'],
    ['Explain (function that does not edit files) update', 'investigation', 'direct'],
    ['Explain foo () fix behavior, do not edit files', 'investigation', 'direct'],
    ['Explain read-only update behavior', 'investigation', 'direct'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, expectedRigor, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // NEW-PUNC-2 & ATK8-PUNC2-1..3: prohibition parentheticals followed by trailing mutation require clarification
  for (const prompt of [
    'Explain handler that fails (do not edit files) fix it',
    'Explain handler that fails (please do not edit files) fix it',
    'Explain handler that fails (read-only, do not edit files) fix it',
    'Explain handler that fails (do not edit files, please) fix it',
    'Explain handler that fails (read-only) fix it',
    'Explain handler that fails (no edits) fix it',
    'Explain handler that fails (without editing files) fix it',
    'Explain handler that fails (you must not edit files) fix it',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Multi-sentence period before space still ends the conditional and routes to refactor
  const multiSentence = routePreflight({ prompt: 'If tests pass. Refactor auth module' });
  assert.equal(multiSentence.route, 'refactor');
  assert.equal(multiSentence.write_allowed, true);
  assert.equal(multiSentence.clarification_needed, false);
});

test('trigger-lint Iteration 9b: coordinated write-object boundaries, PR ship/edit edges, and Fix bug: vs refactor precision', () => {
  // ATK8-GWO-1..5: non-head-noun negations never swallow trailing ", and <verb> <target>"
  for (const [prompt, expectedRoute] of [
    ['Explain code, do not update cache, and edit files', 'feature'],
    ['Explain code, do not delete logs, and refactor code', 'refactor'],
    ['Explain code, do not patch auth, and modify routes', 'feature'],
    ['Explain code, do not update foo, and create tests', 'feature'],
    ['Explain code, do not delete cache and edit files', 'feature'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Head-noun equivalents detect E15 contradiction instead of swallowing ", and <verb> <target>"
  for (const prompt of [
    'Explain code, do not update config, and edit files',
    'Explain code, do not delete tests, and refactor code',
    'Explain code, do not update files and edit code',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Preserved multi-modifier noun lists & descriptive clauses
  for (const prompt of [
    'Fix bug, do not update auth or config files',
    'Fix bug, do not update auth, user, or config files',
    'Fix bug, do not update auth, user, and config files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
  const roMultiMod = routePreflight({ prompt: 'Explain code, do not update auth, user, and config files' });
  assert.equal(roMultiMod.route, 'investigation');
  assert.equal(roMultiMod.write_allowed, false);
  assert.equal(roMultiMod.clarification_needed, false);

  const descMultiMod = routePreflight({ prompt: 'Fix bug where handlers do not update auth or config files' });
  assert.equal(descMultiMod.route, 'bug-fix');
  assert.equal(descMultiMod.write_allowed, true);
  assert.equal(descMultiMod.clarification_needed, false);

  // ATK8-PR-1 & ATK8-PR-5
  const prOxford = routePreflight({ prompt: 'Prepare PR, do not push, deploy, and merge' });
  assert.equal(prOxford.route, 'pr-finishing');
  assert.equal(prOxford.endpoint, 'merge-ready');

  const prTwoClause = routePreflight({ prompt: 'Prepare PR, do not push, and merge PR' });
  assert.equal(prTwoClause.route, 'pr-finishing');
  assert.equal(prTwoClause.endpoint, 'merged');

  const prPushAndEdit = routePreflight({ prompt: 'Explain PR, do not push and edit files' });
  assert.equal(prPushAndEdit.route, 'investigation');
  assert.equal(prPushAndEdit.write_allowed, false);
  assert.equal(prPushAndEdit.clarification_needed, false);

  // ATK8-REF-1..3 & ATK8-REF-6..8 + non-bug-lead negated refactor + rigor preservation
  for (const prompt of [
    'Fix bug: function does not parse or refactor payload',
    'Fix bug: function fails to cleanly refactor payload',
    'Fix bug: function does not simplify or clean up output',
    'Fix bug: rename button crashes on click',
    'Fix the bug: clean up handler crashes on startup',
    'Fix a bug: extract helper throws TypeError',
    'Fix bug where rename button crashes on click',
    'Fix parser that does not parse or refactor payload',
    'Fix parser that does not cleanly refactor or simplify output',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'verified', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Compound active refactors & non-or/nor coordination remain refactor
  for (const prompt of [
    'Fix bug and refactor auth module',
    'Fix the bug and simplify parser',
    'Fix a bug and extract helper',
    'Fix bug; refactor auth module',
    'Fix functions that do not edit files and refactor them',
    'Fix functions that do not pass and refactor them',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 10a: coordinated ship/mutate Oxford commas, edit+push symmetry, and n=30 ReDoS guard', () => {
  for (const [prompt, expectedClarification] of [
    ['Explain PR, do not push, deploy, and edit files', false],
    ['Explain PR, do not edit and push files', false],
    ['Explain PR, do not push and edit files', false],
    ['Explain PR, do not edit, push, and deploy files', false],
    ['Explain code, do not update, patch, and edit files', false],
    ['Fix bug, do not edit and push files', true],
    ['Fix bug, do not push, deploy, and edit files', true],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, expectedClarification, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const [prompt, expectedRoute, expectedEndpoint] of [
    ['Prepare PR, do not push, and edit files', 'pr-finishing', 'merge-ready'],
    ['Prepare PR, do not push, and merge PR', 'pr-finishing', 'merged'],
    ['Explain PR, do not push, and edit files', 'feature', 'implement-and-verify'],
    ['Explain code, do not update auth, user, and edit files', 'feature', 'implement-and-verify'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'verified', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, expectedEndpoint, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  const orEdit = routePreflight({ prompt: 'Explain code, do not update auth, or edit files' });
  assert.equal(orEdit.route, 'investigation');
  assert.equal(orEdit.write_allowed, false);
  assert.equal(orEdit.clarification_needed, false);

  // Bounded n=30 ReDoS timing checks (<5000ms total including host probes; no exponential backtracking)
  const t1 = performance.now();
  const redosPr = routePreflight({ prompt: `Prepare PR, do not ${'push, push and '.repeat(30)}foo` });
  const dt1 = performance.now() - t1;
  assert.equal(redosPr.route, 'pr-finishing');
  assert.equal(redosPr.endpoint, 'merge-ready');
  assert.ok(dt1 < 5000, `Expected <5000ms, got ${dt1.toFixed(1)}ms`);

  const t2 = performance.now();
  const redosRo = routePreflight({ prompt: `Explain PR, do not ${'push, push, or '.repeat(30)}foo` });
  const dt2 = performance.now() - t2;
  assert.equal(redosRo.route, 'investigation');
  assert.equal(redosRo.write_allowed, false);
  assert.ok(dt2 < 5000, `Expected <5000ms, got ${dt2.toFixed(1)}ms`);
});

test('trigger-lint Iteration 10b: polite fillers in parens, noun-modifier (read-only) phrases, nested/punctuated parens, and Fix bug: symptom precision', () => {
  // Challenge 1: kindly/just/only inside prohibition parens followed by trailing mutation
  for (const prompt of [
    'Inspect handler that fails (kindly do not edit files) fix it',
    'Inspect handler that fails (just do not edit files) fix it',
    'Inspect handler that fails (only do not edit files) fix it',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  const nonSplitParen = routePreflight({ prompt: 'Explain handler (just like v1) update behavior, do not edit files' });
  assert.equal(nonSplitParen.route, 'investigation');
  assert.equal(nonSplitParen.write_allowed, false);
  assert.equal(nonSplitParen.clarification_needed, false);

  // Challenge 2: noun-modifier (read-only)/(no edits) phrases vs trailing imperatives
  for (const [prompt, expectedRoute, expectedRigor] of [
    ['Explain (read-only) update behavior', 'investigation', 'direct'],
    ['Explain (no edits) patch behavior', 'investigation', 'direct'],
    ['Review PR (read-only) fix behavior', 'review-only', 'verified'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, expectedRigor, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Challenge 2 & 3: trailing imperative and punctuated/nested prohibition parens require clarification
  for (const prompt of [
    'Explain (read-only) fix it',
    'Explain handler that fails (do not edit files.) fix it',
    'Explain handler that fails (read-only!) fix it',
    'Explain handler that fails (no edits!) fix it',
    'Explain handler that fails (do not edit foo() files) fix it',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Challenge 5: Fix bug: symptom predicates, multi-modifier leads, and multi-word negated refactors
  for (const prompt of [
    'Fix bug: save button fails and rename button crashes',
    'Fix bug: copy and extract throws TypeError',
    'Fix bug: click save and rename crashes',
    'Fix bug: drag and clean up fails',
    'Fix bugs: copy and extract throws TypeError',
    'Fix critical auth bug: rename button crashes',
    'Fix crash: rename button fails',
    'Fix parser that does not handle empty inputs or refactor payload',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'verified', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Compound active refactors preserved
  for (const prompt of [
    'Fix bug and refactor auth module',
    'Fix bug and rename handler',
    'Fix bug; refactor auth module',
    'Fix functions that do not pass and refactor them',
    'Fix crash and rename button',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 11a: objectless coordinated write/ship prohibitions, 2-clause comma-and, refactor guardrails, and ReDoS guard', () => {
  // Objectless coordinated prohibitions without trailing mutating action
  for (const [prompt, expectedRoute] of [
    ['Explain PR, do not push and edit', 'investigation'],
    ['Explain PR, do not push, deploy, and edit', 'investigation'],
    ['Review PR, do not push and edit', 'review-only'],
    ['Explain code, do not refactor and edit', 'investigation'],
    ['Prepare PR, do not push, edit, or merge', 'investigation'],
    ['Explain PR, do not edit, push, or deploy', 'investigation'],
    ['Explain PR, do not edit and push', 'investigation'],
    ['Explain PR, do not refactor', 'investigation'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Objectless coordinated prohibitions paired with bug-fix mutation require clarification
  for (const prompt of [
    'Fix bug, do not push and edit',
    'Fix bug, do not push or edit',
    'Fix bug, do not update or edit',
    'Fix bug in handler that fails and do not push and edit',
    'Fix bug in handler that fails and do not refactor and edit',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // 2-clause ", and" positive second clause preserved
  for (const [prompt, expectedRoute, expectedEndpoint] of [
    ['Prepare PR, do not push, and edit', 'pr-finishing', 'merge-ready'],
    ['Explain PR, do not push, and edit', 'feature', 'implement-and-verify'],
    ['Prepare PR, do not push, and merge PR', 'pr-finishing', 'merged'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, expectedEndpoint, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Descriptive bug reports with negated non-core verbs preserved
  for (const prompt of [
    'Fix bug: function does not refactor',
    'Fix bug: handlers do not update or delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // ReDoS guard on long coordinated objectless verb chains
  const t0 = performance.now();
  const redosObj = routePreflight({ prompt: `Explain PR, do not ${'push, '.repeat(30)}and edit` });
  const dt0 = performance.now() - t0;
  assert.equal(redosObj.route, 'investigation');
  assert.equal(redosObj.write_allowed, false);
  assert.equal(redosObj.clarification_needed, false);
  assert.ok(dt0 < 5000, `Expected <5000ms, got ${dt0.toFixed(1)}ms`);
});

test('trigger-lint Iteration 11b: simply/now paren fillers, purpose-clause symptom guards, noun-modifier (read-only) heads, and paren call args', () => {
  // Findings 1 & 4: simply/now filler adverbs and foo(a, b) paren args inside prohibition parens
  for (const prompt of [
    'Inspect handler that fails (simply do not edit files) fix it',
    'Inspect handler that fails (now do not edit files) fix it',
    'Inspect handler that fails (do not edit foo(a, b) files) fix it',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Non-prohibition (now that ...) parenthetical must not trigger read-only blocking
  const nowThat = routePreflight({ prompt: 'Inspect handler that fails (now that tests pass) fix it' });
  assert.equal(nowThat.route, 'bug-fix');
  assert.equal(nowThat.write_allowed, true);
  assert.equal(nowThat.clarification_needed, false);

  // Finding 2: purpose/subordinate conjunctions stop SYMPTOM_GUARD_WORD_SRC
  for (const prompt of [
    'Fix bug and refactor auth so it never fails',
    'Fix bug and refactor auth so it returns clean JSON',
    'Fix bug; refactor auth so it never fails',
    'Fix bug: parser throws TypeError and refactor auth so it never fails',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Guardrail: real symptom predicates remain bug-fix
  const symptomBug = routePreflight({ prompt: 'Fix bug: save button fails and rename button crashes' });
  assert.equal(symptomBug.route, 'bug-fix');
  assert.equal(symptomBug.write_allowed, true);
  assert.equal(symptomBug.clarification_needed, false);

  // Finding 3: expanded singular noun-modifier heads & leading adverbs vs trailing imperatives
  for (const prompt of [
    'Explain (read-only) update path',
    'Explain (read-only) patch step',
    'Explain (read-only) fix check',
    'Explain (read-only) just update behavior',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'direct', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Explain (read-only) fix it',
    'Explain (read-only) update config',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 12a: objectless coordinated ship+mutate prohibitions, comma-and guardrails, and ReDoS guard', () => {
  // Objectless coordinated ship + extended mutate prohibitions without trailing mutating action
  for (const [prompt, expectedRoute] of [
    ['Explain PR, do not push and update', 'investigation'],
    ['Explain PR, do not push, deploy, and update', 'investigation'],
    ['Explain PR, do not push and patch', 'investigation'],
    ['Explain PR, do not push and refactor', 'investigation'],
    ['Explain PR, do not push and delete', 'investigation'],
    ['Explain PR, do not push and remove', 'investigation'],
    ['Explain PR, do not deploy and update', 'investigation'],
    ['Explain PR, do not update and push', 'investigation'],
    ['Explain PR, do not push, update, and deploy', 'investigation'],
    ['Review PR, do not push and update', 'review-only'],
    ['Explain PR, do not refactor', 'investigation'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Contradictory Fix bug + objectless coordinated ship+mutate requires clarification
  for (const prompt of [
    'Fix bug, do not push and update',
    'Fix bug, do not push or update',
    'Fix bug, do not push and patch',
    'Fix bug, do not push and refactor',
    'Fix bug, do not push and delete',
    'Fix bug, do not push and remove',
    'Fix bug, do not deploy and update',
    'Fix bug in handler that fails and do not push and update',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Guardrails: descriptive bug reports & 2-clause / multi-clause ", and" positive second clauses
  for (const prompt of [
    'Fix bug: handlers do not update or delete',
    'Fix bug: handlers do not update, patch, or delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const [prompt, expectedRoute, expectedEndpoint] of [
    ['Prepare PR, do not push, and edit', 'pr-finishing', 'merge-ready'],
    ['Prepare PR, do not push, and merge PR', 'pr-finishing', 'merged'],
    ['Prepare PR, do not push, deploy, and merge, and edit', 'pr-finishing', 'merge-ready'],
    ['Prepare PR, do not push, deploy, and merge, and edit files', 'pr-finishing', 'merge-ready'],
    ['Explain PR, do not push, and edit', 'feature', 'implement-and-verify'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, expectedEndpoint, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // ReDoS checks on long matching and failing objectless chains
  for (const [prompt, expectedRoute, expectedWrite] of [
    [`Explain PR, do not ${'push, '.repeat(30)}deploy, and update`, 'investigation', false],
    [`Explain PR, do not ${'push, '.repeat(30)}update`, 'investigation', false],
    [`Explain PR, do not ${'update, '.repeat(30)}foo`, 'investigation', false],
  ]) {
    const t0 = performance.now();
    const r = routePreflight({ prompt });
    const dt = performance.now() - t0;
    assert.equal(r.route, expectedRoute);
    assert.equal(r.write_allowed, expectedWrite);
    assert.ok(dt < 5000, `Expected <5000ms, got ${dt.toFixed(1)}ms`);
  }
});

test('trigger-lint Iteration 12b: host/we normative modal prohibitions, BUG-FP-17 preservation, infinitive to symptom guard, and plural read-only noun heads', () => {
  // Host & we normative modal prohibitions across main, relative, adverbial, and period-split clauses
  for (const prompt of [
    'Fix bug, agy must not edit files',
    'Fix bug, claude must not edit files',
    'Fix bug, claude code must not edit files',
    'Fix bug, codex must not edit files',
    'Fix bug, opencode must not edit files',
    'Fix bug, we must not edit files',
    'Fix bug, agy should not edit files',
    "Fix bug, we won't edit files",
    "Fix bug, agy mustn't edit files",
    'Fix bug in handler that fails and agy must not edit files',
    'Fix bug in handler that agy must not edit files',
    'Fix bug where agy must not edit files',
    'Inspect handler that fails.simply agy must not edit files.fix it',
    'Inspect handler that fails.agy must not edit files.fix it',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Guardrails: BUG-FP-17 & descriptive inability/domain rules remain writable bug-fixes
  for (const prompt of [
    'Fix bug: Claude Code cannot edit files in workspace',
    'Fix bug: we must not allow anonymous users to edit profile',
    'Fix bug in handler that claude cannot edit',
    'Fix bug in handler that fails and claude cannot edit files',
    'Fix bug where we cannot modify records',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Infinitive "to" stops SYMPTOM_GUARD_WORD_SRC so compound refactors route to refactor
  for (const prompt of [
    'Fix bug and refactor auth to never fail',
    'Fix bug and refactor auth to return clean JSON',
    'Fix bug and refactor auth to return data',
    'Fix bug and refactor auth to fail less',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Guardrail: real symptom predicates without infinitive "to" stay bug-fix
  const symptomBug = routePreflight({ prompt: 'Fix bug where login fails and simplify button never works' });
  assert.equal(symptomBug.route, 'bug-fix');
  assert.equal(symptomBug.write_allowed, true);
  assert.equal(symptomBug.clarification_needed, false);

  // Plural (read-only) noun-modifier heads & now/please adverbs vs trailing imperatives
  for (const prompt of [
    'Explain (read-only) update paths',
    'Explain (read-only) patch steps',
    'Explain (read-only) fix checks',
    'Explain (read-only) update handlers',
    'Explain (read-only) change functions',
    'Explain (read-only) update strategies',
    'Explain (read-only) now update path',
    'Explain (read-only) please update path',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'direct', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Explain (read-only) fix it',
    'Explain (read-only) please update config',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }
});

test('trigger-lint Iteration 13a: host/we pre-modal adverbs, may/never prohibitions, and O(n) clause masking ReDoS guard', () => {
  for (const prompt of [
    'Fix bug where agy must never edit files',
    'Fix bug where handlers fail and agy must never edit files',
    'Fix bug in handler that fails and agy must never edit files',
    'Fix bug in handler that fails and claude must never edit files',
    'Fix bug in handler that fails and we must never edit files',
    'Fix bug in handler that agy must never edit files',
    'Inspect handler that fails.agy must never edit files.fix it',
    'Fix bug where handlers fail and agy really must not edit files',
    'Fix bug, agy really must not edit files',
    'Fix bug, the agent really must not edit files',
    'Fix bug, agy may not edit files',
    'Fix bug, we may not edit files',
    'Fix bug where agy may not edit files',
    'Fix bug in handler that fails and agy may not edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Prepare PR where CI fails and claude must never merge, and merge PR',
    'Prepare PR where CI fails and claude may not merge, and merge PR',
    'Prepare PR where CI fails and claude really must not merge, and merge PR',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Guardrails: BUG-FP-17 & descriptive domain constraints stay writable bug-fix
  for (const prompt of [
    'Fix bug: Claude Code cannot edit files in workspace',
    'Fix bug: users must never delete comments',
    'Fix bug: we must never allow anonymous users to edit profile',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // O(n) scaling check on maskDescriptiveClauses & modal adverb chains (n=2000 & n=4000)
  for (const [n, limitMs] of [
    [2000, 5000],
    [4000, 5000],
  ]) {
    const chain = `Fix bug ${'in handler that fails and '.repeat(n)}agy must never edit files`;
    const t0 = performance.now();
    const r = routePreflight({ prompt: chain });
    const dt = performance.now() - t0;
    assert.equal(r.route, 'investigation');
    assert.equal(r.write_allowed, false);
    assert.ok(dt < limitMs, `MODAL_HOST_WE_CHAIN n=${n} took ${dt.toFixed(1)}ms`);
  }
});

test('trigger-lint Iteration 13b: objectless EXTENDED_MUTATE chains, and-also, prepositional outcome guard, noun-modifier heads, nested parens, and O(n) ReDoS checks', () => {
  // Objectless extended-mutate chains without trailing write action
  for (const [prompt, expectedRoute] of [
    ['Explain PR, do not update and delete', 'investigation'],
    ['Explain PR, do not patch and refactor', 'investigation'],
    ['Review PR, do not update and delete', 'review-only'],
    ['Explain PR, do not push and also update', 'investigation'],
    ['Explain foo(), do not update and delete', 'investigation'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Contradictory Fix bug + objectless extended-mutate chains & and-also
  for (const prompt of [
    'Fix bug, do not update or delete',
    'Fix bug, do not update, patch, or delete',
    'Fix bug, do not push and also update',
    'Fix bug when handlers do not modify X and also prohibit any edits',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Descriptive guardrails & and-also positive second clauses
  for (const prompt of [
    'Fix bug: handlers do not update or delete',
    'Fix bug: handlers do not update and delete',
    'Fix bug: handlers simply do not update or delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  const prAndAlso = routePreflight({ prompt: 'Prepare PR, do not push, and also edit' });
  assert.equal(prAndAlso.route, 'pr-finishing');
  assert.equal(prAndAlso.write_allowed, true);
  assert.equal(prAndAlso.endpoint, 'merge-ready');
  assert.equal(prAndAlso.clarification_needed, false);

  const explainAndAlso = routePreflight({ prompt: 'Explain PR, do not push, and also edit' });
  assert.equal(explainAndAlso.route, 'feature');
  assert.equal(explainAndAlso.write_allowed, true);
  assert.equal(explainAndAlso.clarification_needed, false);

  // Prepositional outcome guard in ACTIVE_COORD_REFACTOR_RE
  for (const prompt of [
    'Fix bug and refactor auth without errors',
    'Fix bug and refactor auth with zero errors',
    'Fix bug and refactor auth for fewer crashes',
    'Fix bug and refactor auth avoiding errors',
    'Fix bug and refactor auth for cleaner returns',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Fix bug: rename button with icon crashes',
    'Fix bug where login fails and rename button with icon crashes',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Noun-modifier heads & nested 1-level paren args
  for (const head of ['routes', 'tests', 'scripts', 'schemas', 'modules']) {
    const prompt = `Explain (read-only) update ${head}`;
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'direct', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  const nestedParen = routePreflight({
    prompt: 'Inspect handler that fails (do not edit foo(bar(1), 2) files) fix it',
  });
  assert.equal(nestedParen.route, 'investigation');
  assert.equal(nestedParen.write_allowed, false);
  assert.equal(nestedParen.write_boundary, 'none');
  assert.equal(nestedParen.clarification_needed, true);

  // O(n) ReDoS checks at n=2000 & n=4000
  for (const [buildPrompt, expectedRoute, expectedWrite] of [
    [(n) => `Prepare PR, do not ${'push, push and '.repeat(n)}foo`, 'pr-finishing', true],
    [(n) => `Explain PR, do not ${'update, patch, or '.repeat(n)}foo`, 'investigation', false],
    [(n) => `Explain PR, do not ${'push and also '.repeat(n)}update`, 'investigation', false],
    [(n) => `Inspect handler that fails (do not edit foo(${'('.repeat(n)} files) fix it`, 'investigation', false],
    [(n) => `Inspect handler that fails (do not edit foo(${'('.repeat(n)}`, 'investigation', false],
  ]) {
    for (const n of [2000, 4000]) {
      const t0 = performance.now();
      const r = routePreflight({ prompt: buildPrompt(n) });
      const dt = performance.now() - t0;
      assert.equal(r.route, expectedRoute);
      assert.equal(r.write_allowed, expectedWrite);
      assert.ok(dt < 5000, `ReDoS check n=${n} took ${dt.toFixed(1)}ms`);
    }
  }
});

test('trigger-lint Iteration 14a: objectless mutates, relative branch-6 ship/mutate stops, closing delimiters, spaced slash, and O(n) ReDoS checks', () => {
  // High #1: PR branch-6 ship stops (and/or do not merge [PR])
  for (const prompt of [
    'Prepare PR for branch that fails and do not merge, then merge PR',
    'Prepare PR for branch that fails and do not merge PR, then merge PR',
    'Prepare PR for branch that fails or do not merge PR, then merge PR',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'pr-finishing', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.endpoint, 'merge-ready', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // High #1: Objectless single extended/core mutates inside and outside relative clauses
  for (const prompt of [
    'Fix bug in handler that fails and do not update',
    'Fix bug in handler that fails and do not modify',
    'Fix bug in handler that fails and do not patch',
    'Fix bug in handler that fails and do not delete',
    'Fix bug in handler that fails and do not touch',
    'Fix bug when handlers do not modify X and do not update',
    'Fix bug, do not update',
    'Fix bug, do not patch',
    'Fix bug, do not delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  const explainObjectless = routePreflight({ prompt: 'Explain PR, do not update' });
  assert.equal(explainObjectless.route, 'investigation');
  assert.equal(explainObjectless.write_allowed, false);
  assert.equal(explainObjectless.clarification_needed, false);

  // High #1 guardrails: descriptive objects (modify X, them, state) and ATK8-GWO remain writable
  for (const prompt of [
    'Fix bug: functions that fail and do not modify X',
    'Fix functions that fail and do not modify X',
    'Fix functions that fail and do not modify them',
    'Fix records that match filter and do not update them',
    'Fix handlers that validate items and do not delete them',
    'Fix bug in handlers that crash and do not update state',
    'Fix bug when handlers fail and do not modify X',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const [prompt, expectedRoute] of [
    ['Explain code, do not update cache, and edit files', 'feature'],
    ['Explain code, do not delete cache and edit files', 'feature'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // High #2: Closing delimiters ), ], }, |, > and whitespace-bounded / before prohibitions
  for (const prompt of [
    'Fix bug (in auth) do not edit files',
    'Fix bug [auth] do not edit files',
    'Fix bug {auth} do not edit files',
    'Fix bug | do not edit files',
    'Fix bug > do not edit files',
    'Fix bug / do not edit files',
    'Fix bug (in auth) do not update or delete',
    'Fix bug [auth] do not update or delete',
    'Fix bug / do not update or delete',
    'Fix bug, (in auth) do not update or delete',
    'Fix bug in handler that fails (in auth) do not edit files',
    'Fix bug in handler that fails [auth] do not edit files',
    'Fix bug in handler that fails / do not edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const prompt of [
    'Explain PR (in auth) do not update and delete',
    'Explain PR / do not update and delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // High #2 guardrails: path tokens (src/do, foo/bar) and descriptive (some) handlers stay writable
  for (const prompt of [
    'Fix bug: (some) handlers do not update or delete',
    'Fix bug in src/do',
    'Fix bug in foo/bar',
    'Fix bug in src/avoid/handler.js',
    'Fix bug in handler that fails (v2) and does not edit files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // O(n) ReDoS checks at n=4000 for closing delimiters, slash separators, and branch-6 relative stops
  for (const [buildPrompt, expectedRoute, expectedWrite] of [
    [(n) => `Fix bug ${'(auth) '.repeat(n)}do not edit files`, 'investigation', false],
    [(n) => `Fix bug ${'/ '.repeat(n)}do not edit files`, 'investigation', false],
    [(n) => `Fix bug in handler that ${'fails and does not '.repeat(n)}update`, 'bug-fix', true],
    [(n) => `Prepare PR for branch that ${'fails and '.repeat(n)}do not merge PR, then merge PR`, 'pr-finishing', true],
  ]) {
    const t0 = performance.now();
    const r = routePreflight({ prompt: buildPrompt(4000) });
    const dt = performance.now() - t0;
    assert.equal(r.route, expectedRoute);
    assert.equal(r.write_allowed, expectedWrite);
    assert.ok(dt < 5000, `Iteration 14a ReDoS n=4000 took ${dt.toFixed(1)}ms`);
  }
});

test('trigger-lint Iteration 14b: outcome-causation gerunds in active refactor, noun-modifier heads, and O(n) ReDoS checks', () => {
  // Medium #3: without <gerund> ... <symptom> and for fixing|resolving|stopping|catching|handling <symptom>
  for (const prompt of [
    'Fix bug and refactor auth without throwing errors',
    'Fix bug and refactor auth without causing errors',
    'Fix bug and refactor auth without breaking returns',
    'Fix bug and refactor auth without introducing errors',
    'Fix bug and refactor auth without throwing any new errors',
    'Fix bug and refactor auth without causing parser errors',
    'Fix bug and refactor auth without any new errors',
    'Fix bug and refactor auth for fixing errors',
    'Fix bug and refactor auth for resolving errors',
    'Fix bug and refactor auth for stopping crashes',
    'Fix bug and refactor auth for catching errors',
    'Fix bug and refactor auth for handling errors',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Medium #3 guardrails: lock crashes and error handling crashes stay bug-fix
  for (const prompt of [
    'Fix bug and clean up handler without lock crashes',
    'Fix bug where login fails and clean up error handling crashes',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Low #4: helpers, adapters, configs, templates, endpoints (+ singular helper|adapter|template|endpoint)
  for (const head of [
    'helpers',
    'helper',
    'adapters',
    'adapter',
    'configs',
    'templates',
    'template',
    'endpoints',
    'endpoint',
  ]) {
    const prompt = `Explain (read-only) update ${head}`;
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.rigor, 'direct', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Low #4 guardrails: singular update config and update files keep clarification_needed: true
  for (const prompt of [
    'Explain (read-only) update config',
    'Explain (read-only) update files',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // O(n) ReDoS checks at n=4000 for without/for gerund chains and noun-modifier chain
  for (const [buildPrompt, expectedRoute, expectedWrite] of [
    [(n) => `Fix bug and refactor auth ${'without throwing '.repeat(n)}errors`, 'refactor', true],
    [(n) => `Fix bug and refactor auth ${'for fixing '.repeat(n)}errors`, 'refactor', true],
    [(n) => `Explain (read-only) ${'update '.repeat(n)}configs`, 'investigation', false],
  ]) {
    const t0 = performance.now();
    const r = routePreflight({ prompt: buildPrompt(4000) });
    const dt = performance.now() - t0;
    assert.equal(r.route, expectedRoute);
    assert.equal(r.write_allowed, expectedWrite);
    assert.ok(dt < 5000, `Iteration 14b ReDoS n=4000 took ${dt.toFixed(1)}ms`);
  }
});

test('trigger-lint Iteration 15: objectless adjunct tails, risking/generating gerunds, guardrails, and O(n) ReDoS checks', () => {
  // Medium #1: objectless extended/core mutates followed by prepositional/temporal/adverbial adjuncts
  for (const prompt of [
    'Fix bug, do not update during review',
    'Fix bug, do not delete before approval',
    'Fix bug, do not refactor without permission',
    'Fix bug, do not patch for now',
    'Fix bug, do not update either',
    'Fix bug, do not update also fix tests',
    'Fix bug, do not update on disk',
    'Fix bug, do not update in place',
    'Fix bug, do not delete anymore',
    'Fix bug, do not patch today',
    'Fix bug, do not refactor via script',
    'Fix bug in handler that fails and do not update during review',
    'Fix bug in handler that fails and do not update for now',
    'Fix bug in handler that fails and do not update without approval',
    'Fix bug in handler that fails and do not update also fix tests',
    'Fix bug in handler that fails and do not modify during review',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'investigation', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_boundary, 'none', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Medium #1 guardrails: descriptive objects & ATK8-GWO remain writable
  for (const prompt of [
    'Fix bug: functions that fail and do not modify X',
    'Fix functions that fail and do not modify them',
    'Fix handlers that validate items and do not delete them',
    'Fix bug in handlers that crash and do not update state',
    'Fix bug: handlers do not update or delete',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  for (const [prompt, expectedRoute] of [
    ['Explain code, do not update cache, and edit files', 'feature'],
    ['Explain code, do not delete logs, and refactor code', 'refactor'],
    ['Explain code, do not patch auth, and modify routes', 'feature'],
    ['Explain code, do not update foo, and create tests', 'feature'],
    ['Explain code, do not delete cache and edit files', 'feature'],
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, expectedRoute, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Low #3: without risking|generating errors route to refactor cleanly
  for (const prompt of [
    'Fix bug and refactor auth without risking errors',
    'Fix bug and refactor auth without generating errors',
    'Fix bug and refactor auth without risking any new errors',
    'Fix bug and refactor auth without generating parser errors',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'refactor', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // Low #3 guardrails: lock crashes & error handling crashes remain bug-fix
  for (const prompt of [
    'Fix bug and clean up handler without lock crashes',
    'Fix bug where login fails and clean up error handling crashes',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.route, 'bug-fix', `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.write_allowed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, false, `${prompt}: ${JSON.stringify(r)}`);
  }

  // O(n) ReDoS checks at n=4000 for adjunct tails and risking/generating chains
  for (const [buildPrompt, expectedRoute, expectedWrite] of [
    [(n) => `Fix bug in handler that ${'fails and does not '.repeat(n)}update during review`, 'bug-fix', true],
    [(n) => `Fix bug in handler that ${'fails and '.repeat(n)}do not update during review`, 'investigation', false],
    [(n) => `Fix bug, do not ${'update, patch, or '.repeat(n)}update during review`, 'investigation', false],
    [(n) => `Fix bug and refactor auth ${'without risking '.repeat(n)}errors`, 'refactor', true],
    [(n) => `Fix bug and refactor auth ${'without generating '.repeat(n)}errors`, 'refactor', true],
  ]) {
    const t0 = performance.now();
    const r = routePreflight({ prompt: buildPrompt(4000) });
    const dt = performance.now() - t0;
    assert.equal(r.route, expectedRoute);
    assert.equal(r.write_allowed, expectedWrite);
    assert.ok(dt < 5000, `Iteration 15 ReDoS n=4000 took ${dt.toFixed(1)}ms`);
  }
});

test('Bug #4: checkpoint schema and CLI support blocked/BLOCKED stage for E10 stop honesty without weakening invalid stage checks', (t) => {
  assert.equal(VALID_CHECKPOINT_STAGES.has('blocked'), true);
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'checkpoint.schema.json'), 'utf8'));
  assert.ok(schema.properties.implementation_status.properties.stage.enum.includes('blocked'));

  const contract = {
    id: 'v021-cp-blocked',
    revision: 1,
    intent: 'Deliver feature slice safely.',
    goal: 'Verify blocked checkpoint handling.',
    non_goals: ['No production deployment'],
    invariants: ['Preserve E07, E10, E13, and E32 guarantees'],
    acceptance: ['All checks verify cleanly'],
    verification: { strategy: 'cli', driver: 'verify/run.mjs', independent_required: true },
    scope: { rule: 'src only', allowed_paths: ['src/base.mjs'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: {
      allow_write: true,
      allow_merge: true,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'orchestrator',
    },
    budget: { max_retries: 2, stop_on_blocked: true },
    owner: 'orchestrator',
  };
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  }, 'sp-v021-cp-');
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const cpJson = path.join(repo, '.stackpowers', 'checkpoint.json');
  const cpMd = path.join(repo, '.stackpowers', 'checkpoint.md');

  const saveUpper = runSp([
    'checkpoint',
    'save',
    '--file',
    cpJson,
    '--md',
    cpMd,
    '--contract',
    contractPath,
    '--repo',
    repo,
    '--stage',
    'BLOCKED',
    '--next-step',
    'Await missing host capability',
    '--json',
  ]);
  assert.equal(saveUpper.status, 0, saveUpper.stdout);
  assert.equal(saveUpper.json?.valid, true);
  assert.equal(saveUpper.json?.checkpoint?.implementation_status?.stage, 'blocked');
  assert.equal(saveUpper.json?.checkpoint?.implementation_status?.stage.toUpperCase(), 'BLOCKED');

  const loaded = runSp(['checkpoint', 'load', '--file', cpJson, '--repo', repo, '--json']);
  assert.equal(loaded.status, 0, loaded.stdout);
  assert.equal(loaded.json?.valid, true);

  const parsedMd = parseCheckpointMarkdown(serializeCheckpointMarkdown(loaded.json.checkpoint));
  assert.equal(validateCheckpoint(parsedMd).valid, true);
  assert.equal(parsedMd.implementation_status.stage, 'blocked');

  const rec = reconcileCheckpoint({ filePath: cpJson, repoDir: repo, contract });
  assert.equal(rec.exitCode, 0, JSON.stringify(rec));
  assert.equal(rec.reconciled, true);

  const brief = runSp([
    'context',
    'compile',
    '--task',
    'T01',
    '--checkpoint',
    cpJson,
    '--contract',
    contractPath,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(brief.status, 0, brief.stdout);
  assert.match(brief.json?.brief || '', /Stage:\s*blocked/);

  const badSave = saveCheckpoint({ filePath: cpJson, contract, repoDir: repo, stage: 'DONE', dryRun: true });
  assert.equal(badSave.ok, false);
  assert.equal(badSave.exitCode, 1);
  assert.ok(badSave.errors.some((e) => e.code === 'E08_BAD_FIELD' && e.field === 'implementation_status.stage'));
});

test('Bare CLI from repo cwd: untracked .stackpowers checkpoint save+reconcile and negative controls', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = 1;\n', 'utf8');
  }, 'sp-v021-bare-cp-');
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'plan/new-boss-death'], { stdio: 'ignore' });

  const contract = {
    id: 'boss-death-epic',
    revision: 1,
    intent: 'Deliver feature slices safely.',
    goal: 'Verify bare CLI checkpoint save and reconcile.',
    non_goals: ['No production deployment'],
    invariants: ['Preserve E08 guarantees'],
    acceptance: ['Checkpoint saves and reconciles cleanly'],
    verification: { strategy: 'cli', driver: 'verify/run.mjs', independent_required: true },
    scope: { rule: 'src only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
    budget: { max_retries: 2, stop_on_blocked: true },
    owner: 'orchestrator',
  };

  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'suite ok\n', 'utf8');

  const cpSave = runSp(['checkpoint', 'save', '--stage', 'BLOCKED', '--json'], repo);
  assert.equal(cpSave.status, 0, `Expected bare checkpoint save exit 0: ${cpSave.stdout}\n${cpSave.stderr}`);
  assert.equal(cpSave.json?.checkpoint?.implementation_status?.stage, 'blocked');
  assert.equal(cpSave.json?.checkpoint?.ownership?.branch, 'plan/new-boss-death');
  assert.equal(cpSave.json?.checkpoint?.ownership?.artifact_identity, gitHead(repo));

  const cpRec = runSp(['checkpoint', 'reconcile', '--json'], repo);
  assert.equal(cpRec.status, 0, `Expected bare checkpoint reconcile exit 0: ${cpRec.stdout}\n${cpRec.stderr}`);
  assert.equal(cpRec.json?.reconciled, true);
  assert.equal(cpRec.json?.git_dirty, false);
  assert.deepEqual(cpRec.json?.drift, []);

  const extraFile = path.join(repo, '.stackpowers', 'extra.txt');
  fs.writeFileSync(extraFile, 'unexpected\n', 'utf8');
  const dirtyRec = runSp(['checkpoint', 'reconcile', '--json'], repo);
  assert.equal(dirtyRec.status, 1);
  assert.equal(dirtyRec.json?.git_dirty, true);
  assert.ok(dirtyRec.json?.drift?.some((d) => d.code === 'GIT_DIRTY_WORKING_TREE'));
  fs.rmSync(extraFile);

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v021-empty-cp-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const noSourceSave = runSp(['checkpoint', 'save', '--stage', 'BLOCKED', '--json'], emptyDir);
  assert.equal(noSourceSave.status, 2);
  assert.ok(noSourceSave.json?.errors?.some((e) => e.code === 'E08_MISSING_SOURCE'));
});
}

// ============================================================================
// Section: m3-context-budget.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function makeFixtureCheckpoint() {
  return {
    goal_intent: {
      goal: 'Implement CSV escaping with RFC 4180 compliance.',
      original_intent: 'Preserve quoted commas cleanly.',
      contract_id: 'csv-01',
      contract_revision: 1,
    },
    non_goals_authority: {
      non_goals: ['Do not add Redis cache', 'Do not modify auth middleware'],
      invariants: ['Existing CSV headers preserved'],
      authority: 'implement-and-verify',
    },
    ownership: {
      owner: 'worker-1',
      branch: 'feat/csv',
      worktree: null,
      artifact_identity: 'abcdef1234567890abcdef1234567890abcdef12',
    },
    implementation_status: {
      implemented: ['src/csv.mjs'],
      not_implemented: [],
      stage: 'implemented',
    },
    verified_state: {
      items: [
        {
          what: 'csv parser',
          how: 'node verify.mjs',
          revision: 'abcdef1234567890abcdef1234567890abcdef12',
          evidence_pointer: '.stackpowers/runs/r1/receipt.json',
          verdict: 'PASS',
        },
      ],
    },
    decisions: [
      { decision: 'Use Node ESM only', rationale: 'Avoid external runtime deps' },
    ],
    rejected_hypotheses: [
      { hypothesis: 'Naive comma split', attempt: 1, reason: 'Fails on embedded commas' },
    ],
    open_blockers: {
      findings: ['Check CRLF edge case'],
      blockers: [],
      waiting_events: [],
    },
    budget_next_step: {
      remaining_budget: '10 steps left',
      authorized_next_step: 'Run verification suite',
    },
    files_to_read: ['src/csv.mjs', 'tests/csv.test.mjs'],
  };
}

test('compileBrief preserves E08 invariants and enforces hard multi-byte-safe UTF-8 byte caps', () => {
  const cp = makeFixtureCheckpoint({
    goal_intent: {
      goal: '🚀 Implement Unicode-safe CSV escaping with tiếng Việt & 日本語 test strings.',
      original_intent: 'Deliver safe UTF-8 CSV escaping.',
      contract_id: 'unicode-task',
      contract_revision: 1,
    },
  });

  const full = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 2048 });
  assert.equal(full.ok, true);
  assert.equal(full.truncated, false);
  assert.ok(full.byte_count <= 2048);
  assert.ok(full.brief.includes('Do not add Redis cache'));
  assert.ok(full.brief.includes('Naive comma split'));
  assert.ok(full.brief.includes('src/csv.mjs'));

  // Combined --max-bytes and --max-tokens uses Math.min
  const minCap = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 400, maxTokens: 32 });
  assert.equal(minCap.ok, true);
  assert.equal(minCap.max_bytes, 128);
  assert.ok(Buffer.byteLength(minCap.brief, 'utf8') <= 128);

  // Tiny 64-byte cap with multi-byte UTF-8 characters must not overflow or corrupt surrogates
  const tiny = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 64 });
  assert.equal(tiny.ok, true);
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.brief.length > 0);
  assert.ok(Buffer.byteLength(tiny.brief, 'utf8') <= 64);
  assert.equal(tiny.brief.includes('\uFFFD'), false);

  // Invalid caps rejected with exitCode 2
  assert.equal(compileBrief({ taskId: 't1', maxBytes: 0 }).exitCode, 2);
  assert.equal(compileBrief({ taskId: 't1', maxBytes: -10 }).exitCode, 2);
  assert.equal(compileBrief({ taskId: 't1', maxTokens: 'abc' }).exitCode, 2);
});

test('recallContext filters by section and query within byte budget', () => {
  const cp = makeFixtureCheckpoint();
  const bySection = recallContext({ checkpoint: cp, section: 'rejected_hypotheses', query: 'comma' });
  assert.equal(bySection.ok, true);
  assert.equal(bySection.matches.rejected_hypotheses.length, 1);
  assert.equal(bySection.matches.decisions, undefined);

  const noMatch = recallContext({ checkpoint: cp, section: 'decisions', query: 'nonexistent-xyz' });
  assert.equal(noMatch.ok, true);
  assert.equal(noMatch.matches.decisions.length, 0);

  const badSection = recallContext({ checkpoint: cp, section: 'unknown-sec' });
  assert.equal(badSection.ok, false);
  assert.equal(badSection.exitCode, 2);
});

test('routeBudget routes tool steps to T0 across all risks (E21) and semantic steps to T1-T4', () => {
  for (const risk of ['low', 'med', 'high']) {
    const toolRoute = routeBudget({ stepType: 'tool', risk });
    assert.equal(toolRoute.ok, true);
    assert.equal(toolRoute.tier, 'T0');
    assert.equal(toolRoute.executor, 'tool');
    assert.equal(toolRoute.model_required, false);
    assert.strictEqual(toolRoute.cost_per_accepted_pr, 'unavailable');
  }

  assert.equal(routeBudget({ stepType: 'semantic', risk: 'low' }).tier, 'T1');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'med' }).tier, 'T2');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'high' }).tier, 'T3');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'high', escalate: true }).tier, 'T4');
});

test('normalizeTelemetry and computeCostMetrics strictly report unavailable for missing/negative/zero-accepted inputs and handle E11 shapes', () => {
  const emptyTel = normalizeTelemetry({ duration_ms: 15, tokens_in: null, cost_usd: -1 });
  assert.strictEqual(emptyTel.duration_ms, 15);
  assert.strictEqual(emptyTel.tokens_in, 'unavailable');
  assert.strictEqual(emptyTel.tokens_out, 'unavailable');
  assert.strictEqual(emptyTel.cost_usd, 'unavailable');
  assert.strictEqual(emptyTel.retries, 'unavailable');

  // Stage breakdown + separate human effort without unit mixing
  const stageCost = computeCostMetrics({
    coord: 0.5,
    impl: 2.0,
    verify: 0.5,
    review: 0.5,
    repair: 0.5,
    accepted: 2,
    human_minutes: 12,
  });
  assert.equal(stageCost.cost_per_accepted_pr, 2);
  assert.equal(stageCost.human_effort.human_minutes, 12);

  // Zero accepted -> strictly unavailable (never 0 or Infinity)
  const zeroAccepted = computeCostMetrics({
    coord: 1,
    impl: 1,
    verify: 1,
    review: 1,
    repair: 1,
    accepted: 0,
  });
  assert.strictEqual(zeroAccepted.cost_per_accepted_pr, 'unavailable');

  // E11 comparisons map: cheap (1*8=8) vs strong (3*2=6)
  const comp = computeCostMetrics({
    comparisons: {
      cheap: { unit_cost: 1, calls: 8, accepted_prs: 1 },
      strong: { unit_cost: 3, calls: 2, accepted_prs: 1 },
    },
  });
  assert.equal(comp.comparison.cheap_total_cost, 8);
  assert.equal(comp.comparison.strong_total_cost, 6);
  assert.equal(comp.comparison.recommended, 'strong');
  assert.equal(comp.cost_per_accepted_pr, 7);

  // Candidates retry-adjusted cost
  const cand = computeCostMetrics({
    candidates: [
      { model: 'cheap', tokens_in: 100, tokens_out: 50, cost_usd: 0.01, retries: 5, accepted: true },
      { model: 'strong', tokens_in: 100, tokens_out: 50, cost_usd: 0.03, retries: 0, accepted: true },
    ],
  });
  assert.equal(cand.cost_per_accepted_pr, 0.045);
  assert.equal(cand.metrics.tokens_in, 200);
  assert.equal(cand.comparison.recommended, 'strong');
});

test('routeBudget enforces E10 host honesty for cursor, unknown hosts, and opencode', () => {
  const cursorRes = routeBudget({ stepType: 'semantic', risk: 'high', host: 'cursor' });
  assert.equal(cursorRes.exitCode, 2);
  assert.equal(cursorRes.status, 'BLOCKED');
  assert.equal(cursorRes.unsupported, true);
  assert.equal(cursorRes.tier, null);

  const unknownRes = routeBudget({ stepType: 'tool', risk: 'low', host: 'unknown-ide' });
  assert.equal(unknownRes.exitCode, 2);
  assert.equal(unknownRes.unsupported, true);
  assert.equal(unknownRes.tier, null);

  const opencodeSem = routeBudget({ stepType: 'semantic', risk: 'med', host: 'opencode' });
  assert.equal(opencodeSem.exitCode, 2);
  assert.equal(opencodeSem.status, 'BLOCKED');
  assert.equal(opencodeSem.host_status, 'unverified-live');
  assert.equal(opencodeSem.tier, null);

  const opencodeTool = routeBudget({ stepType: 'tool', risk: 'low', host: 'opencode' });
  assert.equal(opencodeTool.exitCode, 0);
  assert.equal(opencodeTool.tier, 'T0');
  assert.equal(opencodeTool.host_status, 'unverified-live');
});

test('checkEvidenceReuseEligibility enforces E24 freshness, non-self-approval, and verdict rules', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-e24-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'PASS\n', 'utf8');

  const contract = { id: 'c1', revision: 1, owner: 'worker-1' };
  const withWitness = (receipt) => ({
    ...receipt,
    execution_witness: computeExecutionWitness(receipt),
  });
  const baseReceipt = withWitness({
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'git-commit', identity: 'sha-1' },
    verifier: { id: 'v1', revision: 'vrev-1' },
    scenario: 'e24',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    exit_status: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['verify.log'],
    verdict: 'PASS',
    actor: 'verifier-1',
  });

  const freshRes = checkEvidenceReuseEligibility({
    receipt: baseReceipt,
    contract,
    headSha: 'sha-1',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(freshRes.reusable, true);
  assert.equal(freshRes.required_tier, 'T0');

  const staleRes = checkEvidenceReuseEligibility({
    receipt: baseReceipt,
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(staleRes.reusable, false);
  assert.equal(staleRes.required_tier, 'T2');

  const justifiedRes = checkEvidenceReuseEligibility({
    receipt: {
      ...baseReceipt,
      equivalence_justification: { reason: 'Docs-only change after sha-1', approved_by: 'reviewer-2' },
    },
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(justifiedRes.reusable, true);
  assert.equal(justifiedRes.justified, true);
  assert.equal(justifiedRes.required_tier, 'T0');

  const selfApprovedRes = checkEvidenceReuseEligibility({
    receipt: {
      ...baseReceipt,
      equivalence_justification: { reason: 'Trust me', approved_by: 'worker-1' },
    },
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(selfApprovedRes.reusable, false);

  const failVerdictRes = checkEvidenceReuseEligibility({
    receipt: withWitness({ ...baseReceipt, verdict: 'FAIL', exit_status: 1 }),
    contract,
    headSha: 'sha-1',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(failVerdictRes.reusable, false);
});

test('sp CLI context, budget, and bare-flag guards return clean exit codes without UNIMPLEMENTED', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-cli-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  // Minimal context compile without --checkpoint (T1-F15-02)
  const outBrief = path.join(workDir, 'brief.md');
  const ctxMin = runSp(['context', 'compile', '--task', 'task-1', '--out', outBrief, '--json']);
  assert.equal(ctxMin.status, 0);
  assert.equal(ctxMin.json.ok, true);
  assert.notEqual(ctxMin.json.status, 'UNIMPLEMENTED');
  assert.equal(fs.existsSync(outBrief), true);

  // Bare/missing flags -> exit 2
  assert.equal(runSp(['checkpoint', '--json']).status, 2);
  assert.equal(runSp(['context', '--json']).status, 2);
  assert.equal(runSp(['budget', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--task', 't1', '--max-bytes', '0', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--task', 't1', '--checkpoint', path.join(workDir, 'nope.json'), '--json']).status, 2);
  assert.equal(runSp(['budget', 'route', '--json']).status, 2);
  assert.equal(runSp(['budget', 'route', '--step-type', 'tool', '--risk', '--json']).status, 2);

  // budget report with metrics
  const metricsPath = path.join(workDir, 'metrics.json');
  fs.writeFileSync(metricsPath, JSON.stringify({ duration_ms: 42 }), 'utf8');
  const rep = runSp(['budget', 'report', '--metrics', metricsPath, '--json']);
  assert.equal(rep.status, 0);
  assert.strictEqual(rep.json.cost_per_accepted_pr, 'unavailable');
  assert.strictEqual(rep.json.metrics.tokens_in, 'unavailable');
  assert.strictEqual(rep.json.metrics.duration_ms, 42);
});

test('computeCostMetrics never recommends 0-accepted variants, flags missing failed-run cost, and aggregates duplicate model labels', () => {
  // comparisons: cheap failed (0 accepted) at lower cost vs strong accepted
  const compFailCheap = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 5, accepted_prs: 0 },
      strong: { total_cost: 6, accepted_prs: 1 },
    },
  });
  assert.equal(compFailCheap.comparison.recommended, 'strong');
  assert.equal(compFailCheap.cost_per_accepted_pr, 11);

  // comparisons: zero accepted PRs overall -> recommended: null
  const compNoneAccepted = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 2, accepted_prs: 0 },
      strong: { total_cost: 6, accepted_prs: 0 },
    },
  });
  assert.equal(compNoneAccepted.comparison.recommended, null);
  assert.strictEqual(compNoneAccepted.cost_per_accepted_pr, 'unavailable');

  // candidates: failed cheap vs accepted strong
  const candFailCheap = computeCostMetrics({
    candidates: [
      { model: 'cheap', cost_usd: 0.01, retries: 1, accepted: false },
      { model: 'strong', cost_usd: 2.0, retries: 0, accepted: true },
    ],
  });
  assert.equal(candFailCheap.comparison.recommended, 'strong');
  assert.equal(candFailCheap.cost_per_accepted_pr, 2.02);

  // candidates: missing cost on failed run must propagate as 'unavailable'
  const candMissingFailedCost = computeCostMetrics({
    candidates: [
      { model: 'cheap', accepted: false, retries: 5 },
      { model: 'strong', cost_usd: 2.0, retries: 0, accepted: true },
    ],
  });
  assert.strictEqual(candMissingFailedCost.cost_per_accepted_pr, 'unavailable');
  assert.equal(candMissingFailedCost.comparison.entries.cheap.has_missing_cost, true);
  assert.equal(candMissingFailedCost.comparison.recommended, 'strong');

  // candidates: duplicate model labels aggregate rather than overwrite
  const candDup = computeCostMetrics({
    candidates: [
      { model: 'cheap', cost_usd: 5.0, accepted: false },
      { model: 'cheap', cost_usd: 1.0, accepted: true },
      { model: 'strong', cost_usd: 3.0, accepted: true },
    ],
  });
  assert.equal(candDup.comparison.entries.cheap.total_cost, 6);
  assert.equal(candDup.comparison.entries.cheap.accepted_prs, 1);
  assert.equal(candDup.comparison.entries.cheap.cost_per_accepted_pr, 6);
  assert.equal(candDup.comparison.entries.strong.total_cost, 3);
  assert.equal(candDup.comparison.recommended, 'strong');
  assert.equal(candDup.cost_per_accepted_pr, 4.5);
});

test('compileBrief preserves higher-priority non_goals under tight maxBytes without skipping to lower-priority sections', () => {
  const cp = makeFixtureCheckpoint();
  cp.non_goals_authority.non_goals = [
    'Do not add database storage or external cache layer',
    'Do not rewrite CLI argument parser or subcommands',
    'Do not touch unrelated E2E test directories',
    'Do not add runtime dependencies in package.json',
  ];

  const tight = compileBrief({ taskId: 'csv-01', checkpoint: cp, maxBytes: 300 });
  assert.equal(tight.ok, true);
  assert.equal(tight.truncated, true);
  assert.ok(tight.byte_count <= 300);
  assert.deepEqual(tight.sections_included, ['header', 'non_goals']);
  assert.ok(tight.brief.includes('Do not add database storage'));
  assert.equal(tight.brief.includes('## Files to Read'), false);
  assert.equal(tight.brief.includes('## Rejected Hypotheses'), false);

  // Single huge non-goal that overflows remaining bytes -> truncateUtf8 prefix still keeps non_goals ahead of lower sections
  cp.non_goals_authority.non_goals = [
    'Do not introduce any external persistent datastore, distributed message broker, caching proxy, or background worker daemon into this CLI repository',
  ];
  const singleOverflow = compileBrief({ taskId: 'csv-01', checkpoint: cp, maxBytes: 240 });
  assert.equal(singleOverflow.ok, true);
  assert.equal(singleOverflow.truncated, true);
  assert.ok(singleOverflow.byte_count <= 240);
  assert.deepEqual(singleOverflow.sections_included, ['header', 'non_goals']);
  assert.equal(singleOverflow.brief.includes('## Files to Read'), false);
});

test('sp CLI parses --escalate=false/true properly and supports --help on M3 commands', () => {
  const escFalse = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=false', '--json']);
  assert.equal(escFalse.status, 0);
  assert.equal(escFalse.json.tier, 'T3');

  const escTrue = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=true', '--json']);
  assert.equal(escTrue.status, 0);
  assert.equal(escTrue.json.tier, 'T4');

  const escInvalid = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=maybe', '--json']);
  assert.equal(escInvalid.status, 2);

  for (const cmd of ['checkpoint', 'context', 'budget']) {
    const helpRes = runSp([cmd, '--help', '--json']);
    assert.equal(helpRes.status, 0);
    assert.equal(helpRes.json.ok, true);
    assert.match(helpRes.json.usage, new RegExp(cmd));
  }
});

test('computeCostMetrics handles __proto__ model/comparison keys safely while preserving Object.prototype for deepStrictEqual', () => {
  const candRes = computeCostMetrics({
    candidates: [
      { model: '__proto__', cost_usd: 1.0, accepted: true },
      { model: 'normal', cost_usd: 2.0, accepted: true },
    ],
  });
  assert.notEqual(candRes.comparison, null);
  assert.equal(Object.prototype.hasOwnProperty.call(candRes.comparison.entries, '__proto__'), true);
  assert.equal(candRes.comparison.entries['__proto__'].total_cost, 1);
  assert.equal(candRes.comparison.entries.normal.total_cost, 2);
  assert.equal(candRes.comparison.recommended, '__proto__');
  assert.equal(Object.getPrototypeOf(candRes.comparison.entries), Object.prototype);
  assert.equal(JSON.parse(JSON.stringify(candRes.comparison.entries))['__proto__'].total_cost, 1);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);

  const compRes = computeCostMetrics({
    comparisons: JSON.parse('{"__proto__":{"total_cost":1,"accepted_prs":1},"normal":{"total_cost":2,"accepted_prs":1}}'),
  });
  assert.notEqual(compRes.comparison, null);
  assert.equal(Object.prototype.hasOwnProperty.call(compRes.comparison.entries, '__proto__'), true);
  assert.equal(compRes.comparison.entries['__proto__'].total_cost, 1);
  assert.equal(compRes.comparison.entries.normal.total_cost, 2);
  assert.equal(compRes.comparison.recommended, '__proto__');
  assert.equal(compRes.cost_per_accepted_pr, 1.5);

  const plainComp = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 8, accepted_prs: 1 },
      strong: { total_cost: 6, accepted_prs: 1 },
    },
  });
  assert.deepStrictEqual(plainComp.comparison.entries, {
    cheap: { total_cost: 8, accepted_prs: 1, cost_per_accepted_pr: 8 },
    strong: { total_cost: 6, accepted_prs: 1, cost_per_accepted_pr: 6 },
  });
});

test('P1-2: budget route --host opencode preserves truthful binary_available while keeping semantic BLOCKED and tool T0', (t) => {
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-oc-'));
  t.after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
  const isWin = process.platform === 'win32';
  const shim = path.join(fakeBin, isWin ? 'opencode.cmd' : 'opencode');
  fs.writeFileSync(shim, isWin ? '@echo 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  const env = { ...process.env, SP_DISABLE_PROBE_CACHE: '1', PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` };

  const runWithEnv = (args) => {
    try {
      const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, json: JSON.parse(stdout) };
    } catch (err) {
      return { status: err.status ?? 1, json: JSON.parse(String(err.stdout || '{}')) };
    }
  };

  const sem = runWithEnv(['budget', 'route', '--step-type', 'semantic', '--risk', 'med', '--host', 'opencode', '--json']);
  assert.equal(sem.status, 2);
  assert.equal(sem.json.status, 'BLOCKED');
  assert.equal(sem.json.host_status, 'unverified-live');
  assert.equal(sem.json.binary_available, true);
  assert.equal(sem.json.adapter_verified, false);

  const tool = runWithEnv(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'opencode', '--json']);
  assert.equal(tool.status, 0);
  assert.equal(tool.json.tier, 'T0');
  assert.equal(tool.json.host_status, 'unverified-live');
  assert.equal(tool.json.binary_available, true);
  assert.equal(tool.json.adapter_verified, false);
});
}

// ============================================================================
// Section: m-v050-context-pack.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v200-rc1-cli-ketchup.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function makeGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(
      abs,
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
      'utf8',
    );
  }
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'chore: init fixture'], { cwd: dir, stdio: 'pipe' });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, head };
}

function runSp(args, { cwd = REPO_ROOT } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function writeContract(repoDir, overrides = {}) {
  const contract = {
    id: 'rc1-cli-task',
    revision: 1,
    intent: 'Implement scoped CLI fix',
    goal: 'Implement scoped CLI fix',
    non_goals: ['No unrelated rewrites'],
    invariants: ['Tests pass'],
    acceptance: ['CLI checks pass'],
    verification: { strategy: 'cli', driver: 'verify/run.mjs' },
    scope: { rule: 'authorized paths only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    base_sha: 'a'.repeat(40),
    ...overrides,
  };
  const contractFile = path.join(repoDir, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(contractFile), { recursive: true });
  fs.writeFileSync(contractFile, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  return { contract, contractFile };
}

// ============================================================================
// F7-P1a: sp contract revise --approved-by self-approval guard
// ============================================================================

test('F7-P1a: sp contract revise rejects self-approvers and contract executing owner with exit 1 (E05_SELF_APPROVAL)', (t) => {
  const repoDir = makeTempDir(t, 'sp-rc1-revise-self-');
  const { contractFile } = writeContract(repoDir, {
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
  });
  const beforeBytes = fs.readFileSync(contractFile, 'utf8');

  const blockedActors = [
    'agent',
    'Agent',
    'assistant',
    'self',
    'auto',
    'bot',
    'claude',
    'CLAUDE',
    'codex',
    'agy',
    'gemini',
    'llm',
    'ai',
    'model',
    'worker',
    'worker-1',
  ];

  for (const actor of blockedActors) {
    const res = runSp([
      'contract', 'revise',
      '--repo', repoDir,
      '--approved-by', actor,
      '--goal', 'escalated goal',
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected exit 1 for --approved-by ${actor}, got ${res.status}: ${res.stdout}`);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.exitCode, 1);
    assert.equal(res.json?.code, 'E05_SELF_APPROVAL');
    assert.match(res.json?.error || '', /E05_SELF_APPROVAL/);
  }

  // Alias --approve-by and --dry-run must also reject self-approval
  const aliasRes = runSp([
    'contract', 'revise',
    '--repo', repoDir,
    '--approve-by', 'agent',
    '--goal', 'sneaky alias',
    '--dry-run',
    '--json',
  ]);
  assert.equal(aliasRes.status, 1, aliasRes.stdout);
  assert.equal(aliasRes.json?.code, 'E05_SELF_APPROVAL');

  // Contract file must remain untouched after all rejected attempts
  assert.equal(fs.readFileSync(contractFile, 'utf8'), beforeBytes);

  // Legitimate independent human approver succeeds
  const okRes = runSp([
    'contract', 'revise',
    '--repo', repoDir,
    '--approved-by', 'alice',
    '--goal', 'approved goal',
    '--json',
  ]);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  assert.equal(okRes.json?.ok, true);
  assert.equal(okRes.json?.revision, 2);
  assert.equal(okRes.json?.approved_by, 'alice');
});

// ============================================================================
// F7-P1b: --allow-paths alias + repeatable --allowed-paths / --denied-paths
// ============================================================================

test('F7-P1b: parseArgs, contract init, and contract revise combine repeatable --allow-paths and --allowed-paths', (t) => {
  const parsed = parseArgs([
    'contract', 'revise',
    '--allowed-paths', 'src/**',
    '--allowed-paths', 'lib/**',
    '--allow-paths', 'tests/**',
    '--denied-paths', 'secrets/**',
    '--denied-paths', 'dist/**',
  ]);
  assert.deepEqual(parsed.flags['allowed-paths'], ['src/**', 'lib/**']);
  assert.equal(parsed.flags['allow-paths'], 'tests/**');
  assert.deepEqual(parsed.flags['denied-paths'], ['secrets/**', 'dist/**']);

  const { dir } = makeGitRepo(t, 'sp-rc1-paths-', {
    '.gitignore': '.stackpowers/\n',
    'src/app.mjs': 'export const ok = 1;\n',
    'lib/util.mjs': 'export const u = 2;\n',
    'tests/app.test.mjs': 'export const t = 3;\n',
  });

  // contract init: repeatable --allowed-paths combined with --allow-paths + comma lists
  const initRes = runSp([
    'contract', 'init',
    '--prompt', 'Implement helper updates',
    '--repo', dir,
    '--allow-paths', 'src/**,lib/**',
    '--allowed-paths', 'tests/**',
    '--allowed-paths', 'docs/**',
    '--denied-paths', 'secrets/**',
    '--denied-paths', 'dist/**',
    '--json',
  ]);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.deepEqual(initRes.json?.contract?.scope?.allowed_paths, ['src/**', 'lib/**', 'tests/**', 'docs/**']);
  assert.deepEqual(initRes.json?.contract?.scope?.denied_paths, ['secrets/**', 'dist/**']);

  // contract revise: --allow-paths alias alone
  const revAlias = runSp([
    'contract', 'revise',
    '--repo', dir,
    '--allow-paths', 'src/**',
    '--allow-paths', 'lib/**',
    '--approved-by', 'alice',
    '--json',
  ]);
  assert.equal(revAlias.status, 0, revAlias.stdout + revAlias.stderr);
  assert.deepEqual(revAlias.json?.contract?.scope?.allowed_paths, ['src/**', 'lib/**']);

  // contract revise: repeatable --allowed-paths + --allow-paths combined + repeatable --denied-paths
  const revCombined = runSp([
    'contract', 'revise',
    '--repo', dir,
    '--allowed-paths', 'src/**,tools/**',
    '--allowed-paths', 'tests/**',
    '--allow-paths', 'docs/**',
    '--denied-paths', '.env',
    '--denied-paths', 'certs/**',
    '--approved-by', 'bob',
    '--json',
  ]);
  assert.equal(revCombined.status, 0, revCombined.stdout + revCombined.stderr);
  assert.deepEqual(revCombined.json?.contract?.scope?.allowed_paths, ['src/**', 'tools/**', 'tests/**', 'docs/**']);
  assert.deepEqual(revCombined.json?.contract?.scope?.denied_paths, ['.env', 'certs/**']);

  // Empty values fail closed with usage exit code 2
  const badRes = runSp([
    'contract', 'revise',
    '--repo', dir,
    '--allow-paths', ',',
    '--approved-by', 'alice',
    '--json',
  ]);
  assert.equal(badRes.status, 2, badRes.stdout);
  assert.equal(badRes.json?.ok, false);
});

// ============================================================================
// F7-P1c: sp evidence check-freshness & validate relative paths with --repo
// ============================================================================

test('F7-P1c: evidence validate and check-freshness resolve relative --receipt and --contract against --repo from external CWD', (t) => {
  const target = makeGitRepo(t, 'sp-rc1-ev-target-', {
    '.gitignore': '.stackpowers/\n',
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'verify/run.mjs': 'console.log(JSON.stringify({ verdict: "PASS", properties: ["math"] }));\n',
  });
  const decoy = makeGitRepo(t, 'sp-rc1-ev-decoy-', {
    '.gitignore': '.stackpowers/\n',
    'src/other.mjs': 'export const other = true;\n',
  });
  const externalCwd = makeTempDir(t, 'sp-rc1-ev-extcwd-');

  // Create real contract + witnessed receipt inside target repo
  const initTarget = runSp([
    'contract', 'init',
    '--prompt', 'Update src/app.mjs math helper',
    '--driver', 'verify/run.mjs',
    '--repo', target.dir,
    '--json',
  ], { cwd: externalCwd });
  assert.equal(initTarget.status, 0, initTarget.stdout + initTarget.stderr);

  const verifyTarget = runSp([
    'verify', 'run',
    '--driver', 'verify/run.mjs',
    '--contract', '.stackpowers/contract.json',
    '--out', path.join(target.dir, '.stackpowers', 'receipt.json'),
    '--repo', target.dir,
    '--json',
  ], { cwd: externalCwd });
  assert.equal(verifyTarget.status, 0, verifyTarget.stdout + verifyTarget.stderr);
  assert.equal(verifyTarget.json?.verdict, 'PASS');

  // Place a DIFFERENT invalid decoy contract & receipt in decoy CWD to prove --repo takes precedence over CWD
  fs.mkdirSync(path.join(decoy.dir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(decoy.dir, '.stackpowers', 'contract.json'), '{"id":"decoy","revision":99}\n', 'utf8');
  fs.writeFileSync(path.join(decoy.dir, '.stackpowers', 'receipt.json'), '{"contract_id":"decoy"}\n', 'utf8');

  // 1. From external CWD with NO .stackpowers/
  const freshExt = runSp([
    'evidence', 'check-freshness',
    '--repo', target.dir,
    '--receipt', '.stackpowers/receipt.json',
    '--contract', '.stackpowers/contract.json',
    '--json',
  ], { cwd: externalCwd });
  assert.equal(freshExt.status, 0, freshExt.stdout + freshExt.stderr);
  assert.equal(freshExt.json?.fresh, true);

  const valExt = runSp([
    'evidence', 'validate',
    '--repo', target.dir,
    '--receipt', '.stackpowers/receipt.json',
    '--json',
  ], { cwd: externalCwd });
  assert.equal(valExt.status, 0, valExt.stdout + valExt.stderr);
  assert.equal(valExt.json?.valid, true);

  // 2. From decoy repo CWD that has its own .stackpowers/{contract,receipt}.json
  const freshDecoy = runSp([
    'evidence', 'check-freshness',
    '--repo', target.dir,
    '--receipt', '.stackpowers/receipt.json',
    '--contract', '.stackpowers/contract.json',
    '--json',
  ], { cwd: decoy.dir });
  assert.equal(freshDecoy.status, 0, freshDecoy.stdout + freshDecoy.stderr);
  assert.equal(freshDecoy.json?.fresh, true);

  const valDecoy = runSp([
    'evidence', 'validate',
    '--repo', target.dir,
    '--receipt', '.stackpowers/receipt.json',
    '--json',
  ], { cwd: decoy.dir });
  assert.equal(valDecoy.status, 0, valDecoy.stdout + valDecoy.stderr);
  assert.equal(valDecoy.json?.valid, true);
});

// ============================================================================
// F10-P2a: sp ketchup fails closed on corrupt contract JSON
// ============================================================================

test('F10-P2a: sp ketchup fails closed (exit 2, INVALID, contract_error) on corrupt contract JSON and still handles missing contract', (t) => {
  const { dir } = makeGitRepo(t, 'sp-rc1-ketchup-', {
    '.gitignore': '.stackpowers/\n',
    'README.md': '# Demo\n',
  });

  // 1. Missing contract -> ok: true, exitCode: 0, "Goal: No active contract"
  const missing = generateKetchupBrief({ repoDir: dir });
  assert.equal(missing.ok, true);
  assert.equal(missing.exitCode, 0);
  assert.match(missing.brief, /Goal: No active contract/);

  // 2. Malformed JSON in .stackpowers/contract.json -> ok: false, exitCode: 2, verdict: INVALID, contract_error
  const spDir = path.join(dir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const contractFile = path.join(spDir, 'contract.json');
  fs.writeFileSync(contractFile, '{ "id": "broken", invalid json', 'utf8');

  const outFile = path.join(spDir, 'ketchup-brief.md');
  const corruptLib = generateKetchupBrief({ repoDir: dir, outPath: outFile });
  assert.equal(corruptLib.ok, false);
  assert.equal(corruptLib.exitCode, 2);
  assert.equal(corruptLib.verdict, 'INVALID');
  assert.match(corruptLib.contract_error || '', /corrupt|unreadable/i);
  assert.equal(fs.existsSync(outFile), false, 'Must not write brief output when contract is corrupt');

  const corruptCli = runSp(['ketchup', '--repo', dir, '--json']);
  assert.equal(corruptCli.status, 2, corruptCli.stdout + corruptCli.stderr);
  assert.equal(corruptCli.json?.ok, false);
  assert.equal(corruptCli.json?.verdict, 'INVALID');
  assert.ok(corruptCli.json?.contract_error);
  assert.doesNotMatch(corruptCli.stdout, /No active contract/);

  // 3. Non-object JSON (array) in contract.json -> also fails closed
  fs.writeFileSync(contractFile, '["not", "an", "object"]\n', 'utf8');
  const nonObj = generateKetchupBrief({ repoDir: dir });
  assert.equal(nonObj.ok, false);
  assert.equal(nonObj.exitCode, 2);
  assert.equal(nonObj.verdict, 'INVALID');
  assert.match(nonObj.contract_error || '', /object/i);
});

// ============================================================================
// F10-P2b: tools/lib/manifest/links.mjs #anchor GFM validation
// ============================================================================

test('F10-P2b: links.mjs validates GFM heading slugs, duplicate suffixes, same-file anchors, and reports E23_BROKEN_MD_ANCHOR', (t) => {
  assert.equal(slugifyHeading('Worker Ownership, Scope & Retry Decisions (E02, E03, E09)'), 'worker-ownership-scope--retry-decisions-e02-e03-e09');
  assert.equal(slugifyHeading('Cooperative Guardrails & `PreCompact` Parity'), 'cooperative-guardrails--precompact-parity');

  const sampleDoc = [
    '# Guide Title',
    '## Overview',
    '```md',
    '## Not A Heading Inside Fence',
    '[ignored](#nonexistent-in-fence)',
    '```',
    '## Overview',
    '## Overview',
    '## Scope & Retry (`E03`)',
    '<a id="explicit-html-anchor"></a>',
    'Inline code `[ignored](#also-ignored)` should not trigger.',
    '[same-ok](#overview)',
    '[same-dup1](#overview-1)',
    '[same-dup2](#overview-2)',
    '[same-amp](#scope--retry-e03)',
    '[same-html](#explicit-html-anchor)',
    '[cross-ok](other.md#target-heading)',
    '[code-line](app.mjs#L10-L20)',
    '[remote](https://example.com/doc#anything)',
  ].join('\n');

  const slugs = extractMarkdownHeadingSlugs(sampleDoc);
  assert.equal(slugs.has('guide-title'), true);
  assert.equal(slugs.has('overview'), true);
  assert.equal(slugs.has('overview-1'), true);
  assert.equal(slugs.has('overview-2'), true);
  assert.equal(slugs.has('overview-3'), false);
  assert.equal(slugs.has('scope--retry-e03'), true);
  assert.equal(slugs.has('explicit-html-anchor'), true);
  assert.equal(slugs.has('not-a-heading-inside-fence'), false);

  const extracted = extractMarkdownLinks(sampleDoc);
  assert.deepEqual(extracted, [
    { target: '', anchor: 'overview' },
    { target: '', anchor: 'overview-1' },
    { target: '', anchor: 'overview-2' },
    { target: '', anchor: 'scope--retry-e03' },
    { target: '', anchor: 'explicit-html-anchor' },
    { target: 'other.md', anchor: 'target-heading' },
    { target: 'app.mjs', anchor: 'L10-L20' },
  ]);

  // Temp bundle with valid links, duplicate-heading links, and broken anchors
  const root = makeTempDir(t, 'sp-rc1-links-');
  const otherMd = path.join(root, 'other.md');
  const appJs = path.join(root, 'app.mjs');
  const validMd = path.join(root, 'valid.md');
  const brokenMd = path.join(root, 'broken.md');

  fs.writeFileSync(otherMd, '# Target Heading\n## Notes\n## Notes\n', 'utf8');
  fs.writeFileSync(appJs, 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(validMd, `${sampleDoc}\n[dup-target](other.md#notes-1)\n`, 'utf8');
  fs.writeFileSync(
    brokenMd,
    [
      '# Broken Checks',
      '## Local Section',
      '[bad-same](#missing-local)',
      '[bad-cross](other.md#nonexistent-heading)',
      '[bad-dup](other.md#notes-2)',
      '[bad-file](does-not-exist.md#anything)',
    ].join('\n'),
    'utf8',
  );

  // Valid file produces zero errors
  const validChecked = [];
  const validErrors = [];
  checkMarkdownLinks(validMd, root, validChecked, validErrors);
  assert.deepEqual(validErrors, [], `Expected zero errors on valid.md, got ${JSON.stringify(validErrors)}`);

  // Broken file reports E23_BROKEN_MD_ANCHOR for bad anchors and E23_BROKEN_MD_LINK for missing file
  const brokenChecked = [];
  const brokenErrors = [];
  checkMarkdownLinks(brokenMd, root, brokenChecked, brokenErrors);
  const anchorErrors = brokenErrors.filter((e) => e.code === 'E23_BROKEN_MD_ANCHOR');
  const fileErrors = brokenErrors.filter((e) => e.code === 'E23_BROKEN_MD_LINK');
  assert.equal(anchorErrors.length, 3, `Expected 3 broken anchor errors, got ${JSON.stringify(brokenErrors)}`);
  assert.ok(anchorErrors.some((e) => e.message.includes('#missing-local')));
  assert.ok(anchorErrors.some((e) => e.message.includes('other.md#nonexistent-heading')));
  assert.ok(anchorErrors.some((e) => e.message.includes('other.md#notes-2')));
  assert.equal(fileErrors.length, 1, `Expected 1 missing file error, got ${JSON.stringify(brokenErrors)}`);
  assert.ok(fileErrors[0].message.includes('does-not-exist.md'));
});
}
