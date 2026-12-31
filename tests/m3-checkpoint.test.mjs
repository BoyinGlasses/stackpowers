import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REQUIRED_CHECKPOINT_FIELDS, VALID_CHECKPOINT_STAGES, validateCheckpoint } from '../tools/lib/checkpoint/validate.mjs';
import { buildCheckpointFromContext, saveCheckpoint } from '../tools/lib/checkpoint/store.mjs';
import { parseCheckpointMarkdown, serializeCheckpointMarkdown } from '../tools/lib/checkpoint/markdown.mjs';
import { reconcileCheckpoint } from '../tools/lib/checkpoint/reconcile.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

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
