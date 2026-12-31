import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract as authorityIsReadOnly } from '../tools/lib/authority.mjs';
import { buildUntrackedDiffs, isReadOnlyContract as diffCoreIsReadOnly, isExemptStatePath } from '../tools/lib/diff-core.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { isIgnorableUntrackedStateLine, probeRepoCleanliness } from '../tools/lib/evidence/git-digest.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';

function makeTempDir(t, prefix = 'sp-v0312-af-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function write(dir, rel, text) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
}

function commitAll(dir, message) {
  git(dir, ['add', '-A', '--', '.', ':!.stackpowers']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function makeRepo(t) {
  const dir = makeTempDir(t);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'v0312@stackpowers.local']);
  git(dir, ['config', 'user.name', 'v0312 Tester']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  write(dir, 'src/app.mjs', 'export const v = 1;\n');
  write(dir, 'docs/guide.md', '# Guide\n');
  write(dir, 'tests/app.test.mjs', "import assert from 'node:assert/strict';\nimport { v } from '../src/app.mjs';\nassert.equal(typeof v, 'number');\n");
  const base = commitAll(dir, 'chore: baseline');
  return { dir, base };
}

function makeContract(overrides = {}) {
  return {
    id: 'v0312-authority-freshness',
    revision: 1,
    intent: 'Keep one authority resolver and commit-bound freshness.',
    goal: 'Update src/app.mjs within scope.',
    non_goals: ['No unrelated rewrites'],
    invariants: ['Existing assertions stay intact'],
    acceptance: ['Gate passes only on fresh, in-scope, authorized work'],
    verification: { strategy: 'cli', driver: 'tests/app.test.mjs', independent_required: false },
    scope: { rule: 'src and tests', allowed_paths: ['src/**', 'tests/**'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

const READ_ONLY_REVIEW = {
  endpoint: 'review',
  authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'rev' },
  scope: { rule: 'read-only', forbidden_writes: true },
};

function receiptFor(dir, contract, { artifactKind = 'git-commit', artifactIdentity = null } = {}) {
  write(dir, '.stackpowers/runs/verify.log', 'PASS\n');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind,
    artifactIdentity: artifactIdentity || git(dir, ['rev-parse', 'HEAD']),
    repoDir: dir,
    verifierId: 'v0312',
    verifierPath: path.join(dir, 'tests/app.test.mjs'),
    scenario: 'v0312-authority-freshness',
    properties: ['v0312'],
    command: 'node --test tests/app.test.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  write(dir, '.stackpowers/receipt.json', JSON.stringify(receipt, null, 2));
  return receipt;
}

const gate = (dir, contract, receipt, extra = {}) => evaluateGate({ contract, receipt, repoDir: dir, baseDir: dir, ...extra });
const codes = (res) => (res.violations || []).map((v) => v.code);

const SRC_EDIT_DIFF = [
  'diff --git a/src/app.mjs b/src/app.mjs',
  '--- a/src/app.mjs',
  '+++ b/src/app.mjs',
  '@@ -1 +1 @@',
  '-export const v = 1;',
  '+export const v = 2;',
  '',
].join('\n');

// ---------------------------------------------------------------------------
// P0-4: scope review and gate share ONE authority resolver (authority.mjs)
// ---------------------------------------------------------------------------

test('P0-4: diff-core re-exports authority.mjs so every read-only authority shape agrees', () => {
  assert.equal(diffCoreIsReadOnly, authorityIsReadOnly, 'diff-core must not keep a second parser');
  for (const contract of [
    { endpoint: 'implement-and-verify', authority: 'read-only' },
    { endpoint: 'implement-and-verify', authority: 'readonly' },
    { endpoint: 'implement-and-verify', authority: 'none' },
    { endpoint: 'implement-and-verify', authority: {} },
    { endpoint: 'implement-and-verify', authority: 'bogus' },
    { endpoint: 'review', authority: { allow_write: true } },
    { endpoint: 'implement-and-verify', authority: { allow_write: true }, scope: { forbidden_writes: true } },
  ]) {
    assert.equal(diffCoreIsReadOnly(contract), true, JSON.stringify(contract));
    assert.equal(isExemptStatePath('.stackpowers/deferred-work.md', contract), false, JSON.stringify(contract));
  }
  for (const contract of [
    { endpoint: 'implement-and-verify', authority: { allow_write: true } },
    { endpoint: 'implement-and-verify', authority: 'implement-and-verify' },
    { endpoint: 'merge-ready' },
  ]) {
    assert.equal(diffCoreIsReadOnly(contract), false, JSON.stringify(contract));
  }
});

test('P0-4: scope review rejects src/ edits under authority "read-only", "none", and {}', () => {
  for (const authority of ['read-only', 'none', {}]) {
    const res = reviewScope({ contract: makeContract({ authority }), diffText: SRC_EDIT_DIFF });
    assert.equal(res.verdict, 'FAIL', `authority=${JSON.stringify(authority)} must FAIL: ${JSON.stringify(res.contradictions)}`);
    assert.equal(res.exitCode, 1);
    assert.ok(res.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'), JSON.stringify(authority));
  }
  const ok = reviewScope({ contract: makeContract(), diffText: SRC_EDIT_DIFF });
  assert.equal(ok.verdict, 'PASS', JSON.stringify(ok));
});

test('P0-4: scope review and gate agree on authority "read-only", "none", and {} for committed src/ edit', (t) => {
  const { dir, base } = makeRepo(t);
  write(dir, 'src/app.mjs', 'export const v = 2;\n');
  commitAll(dir, 'feat: edit app');
  for (const authority of ['read-only', 'none', {}]) {
    const contract = makeContract({ authority, base_sha: base });
    const scope = reviewScope({ contract, repoDir: dir });
    assert.equal(scope.verdict, 'FAIL', `scope review authority=${JSON.stringify(authority)}`);
    const res = gate(dir, contract, receiptFor(dir, contract));
    assert.equal(res.verdict, 'FAIL', `gate authority=${JSON.stringify(authority)}: ${JSON.stringify(res)}`);
    assert.ok(codes(res).includes('E15_READ_ONLY_WRITE'), JSON.stringify(res.violations));
  }
});

// ---------------------------------------------------------------------------
// P0-3: gate evaluate enforces read-only contracts (E15) on committed and uncommitted diffs
// ---------------------------------------------------------------------------

test('P0-3: read-only contract with committed src/ edit never PASSes gate (with or without base_sha)', (t) => {
  const { dir, base } = makeRepo(t);
  write(dir, 'src/app.mjs', 'export const v = 2;\n');
  commitAll(dir, 'feat: sneak edit under review');

  // With base_sha
  const contract = makeContract({ ...READ_ONLY_REVIEW, base_sha: base });
  const receipt = receiptFor(dir, contract);
  assert.equal(checkFreshness({ receipt, contract, repoDir: dir }).fresh, true, 'receipt itself is fresh');
  const res = gate(dir, contract, receipt);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.ok(res.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === 'src/app.mjs'), JSON.stringify(res.violations));

  // Legacy read-only contract without base_sha matches scope review on committed HEAD~1..HEAD edit
  const legacyRo = makeContract(READ_ONLY_REVIEW);
  const legacyRes = gate(dir, legacyRo, receiptFor(dir, legacyRo));
  assert.equal(legacyRes.verdict, 'FAIL', JSON.stringify(legacyRes));
  assert.ok(legacyRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === 'src/app.mjs'));

  // Multi-commit branch cannot hide the edit behind a follow-up commit
  write(dir, 'docs/guide.md', '# Guide v2\n');
  commitAll(dir, 'docs: harmless follow-up');
  const res2 = gate(dir, contract, receiptFor(dir, contract));
  assert.equal(res2.verdict, 'FAIL');
  assert.ok(res2.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === 'src/app.mjs'));

  // Positive control: writable contract passes the identical commits
  const writable = makeContract({ base_sha: base, scope: { rule: 'all', allowed_paths: ['**'], forbidden_writes: false } });
  assert.equal(gate(dir, writable, receiptFor(dir, writable)).verdict, 'PASS');
});

test('P0-3: read-only contract with uncommitted src/ edit reports E15', (t) => {
  const { dir, base } = makeRepo(t);
  const contract = makeContract({ ...READ_ONLY_REVIEW, base_sha: base });
  const receipt = receiptFor(dir, contract);
  write(dir, 'src/app.mjs', 'export const v = 3;\n');
  const res = gate(dir, contract, receipt);
  assert.equal(res.verdict, 'FAIL');
  assert.ok(res.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === 'src/app.mjs'), JSON.stringify(res.violations));
  assert.equal(res.action_required, 'revert-unauthorized-writes-under-read-only-contract');

  // Legacy read-only contract without base_sha also rejects uncommitted edit with E15
  const legacy = makeContract(READ_ONLY_REVIEW);
  const legacyRes = gate(dir, legacy, receipt);
  assert.equal(legacyRes.verdict, 'FAIL');
  assert.ok(codes(legacyRes).includes('E15_READ_ONLY_WRITE'));
});

test('P0-3: legitimate read-only review with zero edits relative to base_sha or 1-commit clean tree PASSes', (t) => {
  const { dir } = makeRepo(t);

  // Single-commit clean repo without base_sha
  const singleCommitContract = makeContract(READ_ONLY_REVIEW);
  assert.equal(gate(dir, singleCommitContract, receiptFor(dir, singleCommitContract)).verdict, 'PASS');

  // Multi-commit repo with base_sha === HEAD ignores pre-contract history
  write(dir, 'src/app.mjs', 'export const v = 2;\n');
  const head = commitAll(dir, 'feat: pre-contract work');
  const contract = makeContract({ ...READ_ONLY_REVIEW, base_sha: head });
  const res = gate(dir, contract, receiptFor(dir, contract));
  assert.equal(res.verdict, 'PASS', JSON.stringify(res));
});

test('P0-3: explicit diffText under a read-only contract is rejected with E15', (t) => {
  const { dir } = makeRepo(t);
  const contract = makeContract(READ_ONLY_REVIEW);
  const res = gate(dir, contract, receiptFor(dir, contract), { diffText: SRC_EDIT_DIFF });
  assert.equal(res.verdict, 'FAIL');
  assert.ok(codes(res).includes('E15_READ_ONLY_WRITE'));
});

// ---------------------------------------------------------------------------
// P0-2: dirty repo invalidates every non-working-tree artifact kind (E07)
// ---------------------------------------------------------------------------

test('P0-2: dirty tree fails freshness for build, pr, fixture, and git-commit receipts', (t) => {
  const { dir } = makeRepo(t);
  const contract = makeContract();
  const head = git(dir, ['rev-parse', 'HEAD']);
  for (const kind of ['build', 'pr', 'fixture', 'git-commit']) {
    const receipt = receiptFor(dir, contract, { artifactKind: kind, artifactIdentity: head });
    assert.equal(gate(dir, contract, receipt).verdict, 'PASS', `clean ${kind} positive control`);
  }

  write(dir, 'src/app.mjs', 'export const v = ; // broken, uncommitted\n');
  for (const kind of ['build', 'pr', 'fixture', 'git-commit']) {
    const receipt = receiptFor(dir, contract, { artifactKind: kind, artifactIdentity: head });
    const fresh = checkFreshness({ receipt, contract, repoDir: dir });
    assert.equal(fresh.fresh, false, `${kind} must be stale on a dirty tree`);
    assert.ok(fresh.mismatches.some((m) => m.field === 'artifact.working_tree'), kind);
    const res = gate(dir, contract, receipt);
    assert.equal(res.verdict, 'FAIL', `${kind}: ${JSON.stringify(res)}`);
    assert.ok(res.violations.some((v) => v.code === 'E07_STALE_EVIDENCE' && v.field === 'artifact.working_tree'), kind);
  }
});

test('P0-2: non-git fixture proof with explicit candidate SHA stays fresh', (t) => {
  const dir = makeTempDir(t, 'sp-v0312-nongit-');
  write(dir, 'verify.mjs', 'console.log("ok");\n');
  const sha = 'c'.repeat(40);
  const receipt = createReceipt({
    contractId: 'x', contractRevision: 1, artifactKind: 'fixture', artifactIdentity: sha, repoDir: dir,
    verifierId: 'v', verifierPath: path.join(dir, 'verify.mjs'), scenario: 's', properties: ['p'],
    command: 'node verify.mjs', exitStatus: 0, expected: 'PASS', observed: 'PASS', artifacts: [], verdict: 'PASS', actor: 'a',
  });
  assert.equal(checkFreshness({ receipt, repoDir: dir, headSha: sha }).fresh, true);
  assert.equal(checkFreshness({ receipt, repoDir: dir, headSha: 'd'.repeat(40) }).fresh, false);
});

// ---------------------------------------------------------------------------
// P1-1: untracked receipt/log ignores are scoped strictly to .stackpowers/**
// ---------------------------------------------------------------------------

test('P1-1: only untracked .stackpowers/** control-plane files are ignorable', () => {
  for (const line of [
    '?? .stackpowers/receipt.json',
    '?? .stackpowers/runs/verify.log',
    '?? .stackpowers/history.json',
    '?? .stackpowers/runs/fix.diff',
    '?? .stackpowers/runs/dispatch-ledger.jsonl',
  ]) {
    assert.equal(isIgnorableUntrackedStateLine(line), true, line);
  }
  for (const line of [
    '?? src/payment-receipt.json',
    '?? src/app.log',
    '?? src/contract.json',
    '?? src/history.json',
    '?? src/fix.patch',
    '?? src/changes.diff',
    '?? receipt.json',
    '?? app.log',
    '?? payment-receipt.json',
    '?? nested/.stackpowers-receipt.json',
    '?? .stackpowers/../src/receipt.json',
    '?? .stackpowers/backdoor.mjs',
  ]) {
    assert.equal(isIgnorableUntrackedStateLine(line), false, line);
  }
});

test('P1-1: untracked src/payment-receipt.json (denied) and src/app.log block the gate', (t) => {
  const { dir } = makeRepo(t);
  const contract = makeContract({
    scope: { rule: 'src except receipts', allowed_paths: ['src/**', 'tests/**'], denied_paths: ['src/payment-receipt.json'], forbidden_writes: false },
  });
  const receipt = receiptFor(dir, contract);
  assert.equal(probeRepoCleanliness(dir).dirty, false, 'untracked .stackpowers/ receipt keeps the tree clean');
  assert.equal(gate(dir, contract, receipt).verdict, 'PASS', 'positive control');

  write(dir, 'src/payment-receipt.json', '{"card":"4111"}\n');
  write(dir, 'src/app.log', 'debug\n');
  const state = probeRepoCleanliness(dir);
  assert.equal(state.dirty, true);
  assert.ok(state.dirtyFiles.some((l) => l.includes('src/payment-receipt.json')));
  assert.ok(state.dirtyFiles.some((l) => l.includes('src/app.log')));
  const res = gate(dir, contract, receipt);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
  assert.ok(codes(res).includes('E07_STALE_EVIDENCE'));
  assert.ok(res.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.file === 'src/payment-receipt.json'), JSON.stringify(res.violations));
});

test('P1-1: subdir project does not ignore git-root untracked .stackpowers files', (t) => {
  const { dir } = makeRepo(t);
  const appDir = path.join(dir, 'packages', 'app');
  write(dir, 'packages/app/index.mjs', 'export const x = 1;\n');
  commitAll(dir, 'feat: add subdir package');

  // Subdir's own .stackpowers state is ignorable; git-root .stackpowers outside the subdir prefix is NOT.
  assert.equal(isIgnorableUntrackedStateLine('?? packages/app/.stackpowers/receipt.json', appDir), true);
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/evil.json', appDir), false);
  assert.equal(isIgnorableUntrackedStateLine('?? packages/other/.stackpowers/receipt.json', appDir), false);

  write(dir, 'packages/app/.stackpowers/receipt.json', '{"verdict":"PASS"}\n');
  assert.equal(probeRepoCleanliness(appDir).dirty, false);

  write(dir, '.stackpowers/evil.json', '{"smuggled":true}\n');
  const state = probeRepoCleanliness(appDir);
  assert.equal(state.dirty, true);
  assert.ok(state.dirtyFiles.some((l) => l.includes('.stackpowers/evil.json')), JSON.stringify(state.dirtyFiles));
});

test('P1-4a: isExemptStatePath restricts .stackpowers/runs/ to data extensions only', () => {
  const writable = makeContract();
  for (const dataPath of [
    '.stackpowers/runs/r1/receipt.json',
    '.stackpowers/runs/dispatch-ledger.jsonl',
    '.stackpowers/runs/verify.log',
    '.stackpowers/runs/out.txt',
    '.stackpowers/runs/summary.md',
    '.stackpowers/runs/fix.diff',
    '.stackpowers/runs/fix.patch',
    '.stackpowers/runs/config.yaml',
    '.stackpowers/runs/config.yml',
    '.stackpowers/runs/decisions.tsv',
  ]) {
    assert.equal(isExemptStatePath(dataPath, writable), true, dataPath);
  }
  for (const codePath of [
    '.stackpowers/runs/evil.mjs',
    '.stackpowers/runs/r1/evil.js',
    '.stackpowers/runs/evil.cjs',
    '.stackpowers/runs/evil.py',
    '.stackpowers/runs/evil.sh',
    '.stackpowers/runs/evil.ps1',
    '.stackpowers/runs/evil.exe',
  ]) {
    assert.equal(isExemptStatePath(codePath, writable), false, codePath);
  }
});

test('P1-4b: buildUntrackedDiffs uses lstatSync and does not follow symlinks', (t) => {
  const { dir } = makeRepo(t);
  const outsideDir = makeTempDir(t, 'sp-v0312-symlink-outside-');
  const secretFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretFile, 'TOP_SECRET_SYMLINK_PAYLOAD\n', 'utf8');

  // Test file symlink (if OS permits) AND directory junction/symlink; never follow symlinks to leak file bytes.
  let linkedFile = false;
  try {
    fs.symlinkSync(secretFile, path.join(dir, 'leak-link.txt'), 'file');
    linkedFile = true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
  if (linkedFile) {
    const diff = buildUntrackedDiffs(dir);
    assert.equal(diff.includes('TOP_SECRET_SYMLINK_PAYLOAD'), false, 'buildUntrackedDiffs must not follow file symlinks');
    assert.equal(diff.includes('leak-link.txt'), false, 'buildUntrackedDiffs must skip symlink entries');
  }
  // Also assert source directly uses lstatSync (regression guard even on non-symlink-privileged Windows hosts)
  const diffCoreSrc = fs.readFileSync(path.resolve(process.cwd(), 'tools/lib/diff-core.mjs'), 'utf8');
  const fnSlice = diffCoreSrc.slice(diffCoreSrc.indexOf('export function buildUntrackedDiffs'));
  assert.match(fnSlice.slice(0, 1200), /\blstatSync\s*\(/, 'buildUntrackedDiffs must use lstatSync');
  assert.doesNotMatch(fnSlice.slice(0, 1200), /\bstatSync\s*\(/, 'buildUntrackedDiffs must not call statSync');
});

test('P1-4c/d: explicit scope.denied_paths overrides .stackpowers state exemptions in scope-diff and gate', (t) => {
  const { dir, base } = makeRepo(t);
  const contract = makeContract({
    base_sha: base,
    scope: {
      rule: 'src only and deny deferred-work',
      allowed_paths: ['src/**', 'tests/**'],
      denied_paths: ['.stackpowers/deferred-work.md', '.stackpowers/runs/secret.json'],
      forbidden_writes: false,
    },
  });
  const receipt = receiptFor(dir, contract);
  // Positive control: normal repo without denied files passes both scope review and gate.
  assert.equal(reviewScope({ contract, repoDir: dir }).verdict, 'PASS');
  assert.equal(gate(dir, contract, receipt).verdict, 'PASS');

  // Explicit diffText modifying denied .stackpowers file must FAIL both scope-diff and gate.
  const deniedDeferredDiff = [
    'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/.stackpowers/deferred-work.md',
    '@@ -0,0 +1 @@',
    '+| DW-1 | sneaked |',
    '',
  ].join('\n');
  const scopeDiffRes = reviewScope({ contract, diffText: deniedDeferredDiff });
  assert.equal(scopeDiffRes.verdict, 'FAIL', JSON.stringify(scopeDiffRes));
  assert.ok(
    scopeDiffRes.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === '.stackpowers/deferred-work.md' && /denied_paths/.test(e.detail)),
    JSON.stringify(scopeDiffRes.extra),
  );
  const gateDiffRes = gate(dir, contract, receipt, { diffText: deniedDeferredDiff });
  assert.equal(gateDiffRes.verdict, 'FAIL', JSON.stringify(gateDiffRes));
  assert.ok(
    gateDiffRes.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.type === 'DENIED_PATH' && v.file === '.stackpowers/deferred-work.md'),
    JSON.stringify(gateDiffRes.violations),
  );

  // Untracked denied .stackpowers file on disk must ALSO FAIL both scope-diff and gate.
  write(dir, '.stackpowers/deferred-work.md', '| DW-1 | untracked |\n');
  const scopeDiskRes = reviewScope({ contract, repoDir: dir });
  assert.equal(scopeDiskRes.verdict, 'FAIL', JSON.stringify(scopeDiskRes));
  assert.ok(scopeDiskRes.extra.some((e) => e.file === '.stackpowers/deferred-work.md' && /denied_paths/.test(e.detail)));
  const gateDiskRes = gate(dir, contract, receipt);
  assert.equal(gateDiskRes.verdict, 'FAIL', JSON.stringify(gateDiskRes));
  assert.ok(
    gateDiskRes.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.type === 'DENIED_PATH' && v.file === '.stackpowers/deferred-work.md'),
    JSON.stringify(gateDiskRes.violations),
  );
});

test('P1-4e: read-only gate catches untracked .stackpowers/deferred-work.md and notes.json with E15 while allowing contract and receipt', (t) => {
  const { dir, base } = makeRepo(t);
  const contract = makeContract({ ...READ_ONLY_REVIEW, base_sha: base });
  write(dir, '.stackpowers/contract.json', JSON.stringify(contract, null, 2));
  const receipt = receiptFor(dir, contract);

  // Positive control: contract.json + matching receipt + receipt artifact passes read-only gate.
  const ok = gate(dir, contract, receipt);
  assert.equal(ok.verdict, 'PASS', JSON.stringify(ok));

  // Negative control 1: untracked .stackpowers/deferred-work.md triggers E15_READ_ONLY_WRITE.
  write(dir, '.stackpowers/deferred-work.md', '| DW-1 | unauthorized write |\n');
  const deferredRes = gate(dir, contract, receipt);
  assert.equal(deferredRes.verdict, 'FAIL', JSON.stringify(deferredRes));
  assert.ok(
    deferredRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === '.stackpowers/deferred-work.md'),
    JSON.stringify(deferredRes.violations),
  );
  assert.equal(deferredRes.action_required, 'revert-unauthorized-writes-under-read-only-contract');
  fs.rmSync(path.join(dir, '.stackpowers/deferred-work.md'), { force: true });

  // Negative control 2: untracked .stackpowers/notes.json triggers E15_READ_ONLY_WRITE (both alone and alongside a dirty edit).
  write(dir, '.stackpowers/notes.json', '{"note":"sneaked"}\n');
  const notesRes = gate(dir, contract, receipt);
  assert.equal(notesRes.verdict, 'FAIL', JSON.stringify(notesRes));
  assert.ok(
    notesRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === '.stackpowers/notes.json'),
    JSON.stringify(notesRes.violations),
  );

  // Even when another file makes the working tree dirty, notes.json must still be reported as E15 (not hidden by ignorableUntracked).
  write(dir, 'src/app.mjs', 'export const v = 9;\n');
  const dirtyNotesRes = gate(dir, contract, receipt);
  assert.equal(dirtyNotesRes.verdict, 'FAIL', JSON.stringify(dirtyNotesRes));
  assert.ok(
    dirtyNotesRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === '.stackpowers/notes.json'),
    JSON.stringify(dirtyNotesRes.violations),
  );
  assert.ok(
    dirtyNotesRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE' && v.file === 'src/app.mjs'),
    JSON.stringify(dirtyNotesRes.violations),
  );
});

// ---------------------------------------------------------------------------
// P0-7: scope review defaults its diff base to contract.base_sha
// ---------------------------------------------------------------------------

test('P0-7: clean multi-commit branch cannot hide an earlier out-of-scope commit', (t) => {
  const { dir, base } = makeRepo(t);
  write(dir, 'docs/guide.md', '# out of scope\n');
  commitAll(dir, 'docs: out-of-scope edit');
  write(dir, 'src/app.mjs', 'export const v = 2;\n');
  commitAll(dir, 'feat: in-scope edit');

  const legacy = makeContract();
  assert.equal(reviewScope({ contract: legacy, repoDir: dir }).verdict, 'PASS', 'legacy HEAD~1..HEAD fallback unchanged');

  const contract = makeContract({ base_sha: base });
  const res = reviewScope({ contract, repoDir: dir });
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
  assert.equal(res.base, base);
  assert.ok(res.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'docs/guide.md'), JSON.stringify(res.extra));
  assert.ok(res.changed_files.includes('src/app.mjs'));
});

test('P0-7: dirty tree diffs base_sha against committed, staged, unstaged, and untracked changes', (t) => {
  const { dir, base } = makeRepo(t);
  write(dir, 'docs/guide.md', '# out of scope\n');
  commitAll(dir, 'docs: out-of-scope edit');
  write(dir, 'src/app.mjs', 'export const v = 2;\n');
  git(dir, ['add', 'src/app.mjs']);
  write(dir, 'tests/app.test.mjs', "import assert from 'node:assert/strict';\nimport { v } from '../src/app.mjs';\nassert.equal(typeof v, 'number');\nassert.equal(v, 2);\n");
  write(dir, 'src/new.mjs', 'export const n = 1;\n');

  assert.equal(reviewScope({ contract: makeContract(), repoDir: dir }).verdict, 'PASS', 'legacy diff HEAD hides the commit');

  const res = reviewScope({ contract: makeContract({ base_sha: base }), repoDir: dir });
  assert.equal(res.verdict, 'FAIL');
  assert.ok(res.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'docs/guide.md'));
  for (const f of ['docs/guide.md', 'src/app.mjs', 'tests/app.test.mjs', 'src/new.mjs']) {
    assert.ok(res.changed_files.includes(f), `${f} missing from ${JSON.stringify(res.changed_files)}`);
  }
});

test('P0-7: base_sha at HEAD ignores pre-contract history; invalid or foreign base_sha falls back cleanly', (t) => {
  const { dir } = makeRepo(t);
  write(dir, 'docs/guide.md', '# pre-contract out of scope\n');
  const head = commitAll(dir, 'docs: pre-contract');

  const atHead = reviewScope({ contract: makeContract({ base_sha: head }), repoDir: dir });
  assert.equal(atHead.verdict, 'PASS', JSON.stringify(atHead));
  assert.deepEqual(atHead.changed_files, []);

  // Invalid SHA falls back to HEAD~1..HEAD
  const invalid = reviewScope({ contract: makeContract({ base_sha: '0'.repeat(40) }), repoDir: dir });
  assert.equal(invalid.verdict, 'FAIL');
  assert.equal(invalid.base, 'HEAD~1');

  // Valid commit that is NOT an ancestor of HEAD falls back cleanly
  git(dir, ['checkout', '-q', '--orphan', 'other']);
  git(dir, ['rm', '-rq', '--cached', '.']);
  write(dir, 'other.txt', 'x\n');
  git(dir, ['add', 'other.txt']);
  git(dir, ['commit', '-q', '-m', 'orphan']);
  const foreign = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', '-f', 'main']);
  git(dir, ['clean', '-fdq']);
  const res = reviewScope({ contract: makeContract({ base_sha: foreign }), repoDir: dir });
  assert.equal(res.base, 'HEAD~1');
  assert.equal(res.verdict, 'FAIL');

  // Explicit --base still overrides contract.base_sha
  const explicit = reviewScope({ contract: makeContract({ base_sha: head }), repoDir: dir, base: 'HEAD~1' });
  assert.equal(explicit.base, 'HEAD~1');
  assert.equal(explicit.verdict, 'FAIL');
});
