// Consolidated domain test suite: evidence-and-freshness.test.mjs
// Merged from: m-v0312-authority-freshness.test.mjs, m-v033-freshness.test.mjs, m-v110-tree-equivalence.test.mjs, m-v040-blob-store.test.mjs, m-store-lock.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCachedRepoFactory } from './_helpers.mjs';
import {
  buildContractFixture,
  gitHeadSha,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  REPO_ROOT,
  runCmd,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { isReadOnlyContract as authorityIsReadOnly } from '../tools/lib/authority.mjs';
import { EXCERPT_MAX_BYTES, storeBlob, tailExcerpt } from '../tools/lib/blob-store.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { buildUntrackedDiffs, isExemptStatePath, isReadOnlyContract as diffCoreIsReadOnly } from '../tools/lib/diff-core.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { isIgnorableUntrackedStateLine, probeRepoCleanliness, resolveGitTreeSha } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import {
  appendNdjsonAtomicSync,
  containsRawCredentials,
  copyFileAtomicExclSync,
  isCredentialArtifactPath,
  readNdjsonSafe,
  sanitizeObjectSecrets,
  sanitizeSecrets,
  updateJsonAtomicSync,
  withFileLock,
  withFileLockSync,
  writeJsonAtomicSync,
} from '../tools/lib/store-lock.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m-v0312-authority-freshness.test.mjs
// ============================================================================
{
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

const cloneAfRepo = createCachedRepoFactory('sp-v0312-af-', (dir) => {
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'v0312@stackpowers.local']);
  git(dir, ['config', 'user.name', 'v0312 Tester']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  write(dir, 'src/app.mjs', 'export const v = 1;\n');
  write(dir, 'docs/guide.md', '# Guide\n');
  write(dir, 'tests/app.test.mjs', "import assert from 'node:assert/strict';\nimport { v } from '../src/app.mjs';\nassert.equal(typeof v, 'number');\n");
  const base = commitAll(dir, 'chore: baseline');
  return { base };
});

function makeRepo(t) {
  const { repoDir: dir, base } = cloneAfRepo(t);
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
}

// ============================================================================
// Section: m-v033-freshness.test.mjs
// ============================================================================
{
const contract = buildContractFixture({
  endpoint: 'merge-ready',
  verification: { strategy: 'cli', driver: 'node verify.mjs' },
});
const contractRef = '.stackpowers/contract.json';
const proofRef = '.stackpowers/runs/r1/receipt.json';

function seed(dir) {
  fs.writeFileSync(path.join(dir, 'csv.mjs'), `export const escape = s => s.replaceAll('"', '""');\n`);
  fs.writeFileSync(path.join(dir, 'verify.mjs'), `import assert from 'node:assert/strict';
import { escape } from './csv.mjs';
assert.equal(escape('a"b'), 'a""b');
`);
}

function verify(repoDir, subject = contract) {
  const result = runVerifier({
    repoDir, contract: subject, driverPath: 'verify.mjs', outPath: path.join(repoDir, proofRef),
  });
  assert.equal(result.verdict, 'PASS', result.error);
  return result.receipt;
}

test('E07: legacy command binds a file-only driver across every acceptance path', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    seed(dir);
    fs.copyFileSync(path.join(dir, 'verify.mjs'), path.join(dir, 'twin.mjs'));
  }, { t });
  const declared = (driver) => ({ ...contract, verification: { strategy: 'cli', driver } });
  const receipt = verify(repo, declared('verify.mjs'));
  const { id, revision } = receipt.verifier;
  const legacy = {
    ...receipt, verifier: { id, revision },
    equivalence_justification: { reason: 'Docs only', approved_by: 'reviewer' },
  };
  const proofPath = path.join(repo, proofRef);
  const contractPath = path.join(repo, contractRef);
  const ci = path.join(repo, '.stackpowers/ci-pass.json');
  writeJson(proofPath, legacy);
  writeJson(ci, { head_sha: receipt.artifact.identity, status: 'pass', checks: ['unit'] });
  const cli = (...args) => runSp([...args, '--repo', repo, '--contract', contractPath, '--receipt', proofPath, '--json']).json;
  for (const [driver, valid] of [['verify.mjs', true], ['twin.mjs', false]]) {
    writeJson(contractPath, declared(driver));
    const freshness = cli('evidence', 'check-freshness');
    assert.equal(freshness.fresh, valid, driver);
    if (!valid) assert.ok(freshness.mismatches.some((m) => m.field === 'verifier.path'));
    assert.equal(cli('gate', 'evaluate').verdict, valid ? 'PASS' : 'FAIL');
    assert.equal(cli('budget', 'route', '--step-type', 'tool').evidence_reuse.reusable, valid);
    assert.equal(cli('integration', 'check', '--ci', ci).ready, valid);
    const stop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
    assert.equal(stop.decision, valid ? 'allow' : 'continue');
  }
  writeJson(contractPath, declared('verify.mjs'));
  const suite = runCmd(process.execPath, ['--test', 'verify.mjs', 'twin.mjs'], { cwd: repo });
  assert.equal(suite.status, 0, suite.stderr || suite.stdout);
  const ambiguousReceipt = { ...legacy, command: 'node --test verify.mjs twin.mjs' };
  ambiguousReceipt.execution_witness = computeExecutionWitness(ambiguousReceipt);
  writeJson(proofPath, ambiguousReceipt);
  assert.equal(cli('evidence', 'validate', '--base-dir', repo).valid, true, 'witnessed receipt with ambiguous command stays structurally valid');
  assert.equal(cli('gate', 'evaluate').verdict, 'FAIL', 'ambiguous selection is not one file');
});
}

// ============================================================================
// Section: m-v110-tree-equivalence.test.mjs
// ============================================================================
{
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function matchesSchemaType(value, expectedType) {
  if (Array.isArray(expectedType)) {
    return expectedType.some((t) => matchesSchemaType(value, t));
  }
  switch (expectedType) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

function validateAgainstSchema(schema, value, pointer = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.oneOf) {
    const branchErrors = schema.oneOf.map((branch) => validateAgainstSchema(branch, value, pointer));
    const matches = branchErrors.filter((errs) => errs.length === 0).length;
    if (matches !== 1) {
      errors.push(`${pointer}: expected exactly 1 matching oneOf branch, got ${matches}`);
    }
    return errors;
  }

  if (schema.type && !matchesSchemaType(value, schema.type)) {
    errors.push(`${pointer}: expected type ${JSON.stringify(schema.type)}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${pointer}: value ${JSON.stringify(value)} not in enum`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer}: string shorter than minLength ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${pointer}: string failed pattern ${schema.pattern}`);
    }
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${pointer}: number below minimum ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer}: array shorter than minItems ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(schema.items, item, `${pointer}[${idx}]`));
      });
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req)) {
          errors.push(`${pointer}: missing required property "${req}"`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, key)) {
          errors.push(...validateAgainstSchema(propSchema, value[key], `${pointer}.${key}`));
        }
      }
    }
  }
  return errors;
}

test('contract.schema.json defines optional boolean verification.tree_equivalence and rejects non-booleans', () => {
  const schema = readJson(path.join(REPO_ROOT, 'schemas', 'contract.schema.json'));
  const verificationObjSchema = schema.properties.verification.oneOf[1];
  const prop = verificationObjSchema.properties.tree_equivalence;

  assert.ok(prop, 'Expected verification.oneOf[1].properties.tree_equivalence');
  assert.equal(prop.type, 'boolean');
  assert.equal(typeof prop.description, 'string');
  assert.ok(prop.description.trim().length > 10);
  assert.deepEqual(verificationObjSchema.required, ['strategy']);

  const base = buildContractFixture({
    id: 'schema-tree-equiv',
    verification: { strategy: 'cli', driver: 'node verify.mjs' },
  });
  assert.deepEqual(validateAgainstSchema(schema, base), []);

  for (const validVal of [true, false]) {
    const candidate = { ...base, verification: { ...base.verification, tree_equivalence: validVal } };
    assert.deepEqual(
      validateAgainstSchema(schema, candidate),
      [],
      `Expected tree_equivalence=${JSON.stringify(validVal)} to pass schema validation`,
    );
  }

  for (const invalidVal of ['true', 'false', 1, 0, null, {}, []]) {
    const candidate = { ...base, verification: { ...base.verification, tree_equivalence: invalidVal } };
    const errs = validateAgainstSchema(schema, candidate);
    assert.ok(
      errs.length > 0,
      `Expected non-boolean tree_equivalence=${JSON.stringify(invalidVal)} to fail schema validation`,
    );
  }
});

test('sp contract init --tree-equivalence writes verification.tree_equivalence=true, omits by default, and appears in --help', (t) => {
  const helpTop = runSp(['--help']);
  assert.equal(helpTop.status, 0);
  assert.match(helpTop.stdout, /--tree-equivalence/);

  const helpContract = runSp(['contract', '--help', '--json']);
  assert.equal(helpContract.status, 0, helpContract.stdout + helpContract.stderr);
  assert.match(helpContract.json.usage, /--tree-equivalence/);

  const repoDefault = makeTempDir('sp-v110-default-', { t });
  const defRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoDefault,
    '--json',
  ]);
  assert.equal(defRes.status, 0, defRes.stdout + defRes.stderr);
  assert.equal(defRes.json.saved, true);
  assert.equal(Object.hasOwn(defRes.json.contract.verification, 'tree_equivalence'), false);
  const savedDefault = readJson(path.join(repoDefault, '.stackpowers', 'contract.json'));
  assert.equal(Object.hasOwn(savedDefault.verification, 'tree_equivalence'), false);

  const repoEnabled = makeTempDir('sp-v110-enabled-', { t });
  const enRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoEnabled,
    '--tree-equivalence',
    '--json',
  ]);
  assert.equal(enRes.status, 0, enRes.stdout + enRes.stderr);
  assert.equal(enRes.json.saved, true);
  assert.equal(enRes.json.contract.verification.tree_equivalence, true);
  const savedEnabled = readJson(path.join(repoEnabled, '.stackpowers', 'contract.json'));
  assert.equal(savedEnabled.verification.tree_equivalence, true);

  const repoExplicitFalse = makeTempDir('sp-v110-false-', { t });
  const falseRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoExplicitFalse,
    '--tree-equivalence=false',
    '--json',
  ]);
  assert.equal(falseRes.status, 0, falseRes.stdout + falseRes.stderr);
  assert.equal(Object.hasOwn(falseRes.json.contract.verification, 'tree_equivalence'), false);

  const repoBadFlag = makeTempDir('sp-v110-badflag-', { t });
  const badRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoBadFlag,
    '--tree-equivalence=bogus',
    '--json',
  ]);
  assert.equal(badRes.status, 2, badRes.stdout + badRes.stderr);
  assert.equal(badRes.json.ok, false);
  assert.equal(badRes.json.saved, false);

  const apiEnabled = initContract({
    prompt: 'Fix parser escaping bug in src/parser.mjs',
    repoDir: repoBadFlag,
    dryRun: true,
    treeEquivalence: true,
  });
  assert.equal(apiEnabled.ok, true);
  assert.equal(apiEnabled.contract.verification.tree_equivalence, true);

  const apiInvalid = initContract({
    prompt: 'Fix parser escaping bug in src/parser.mjs',
    repoDir: repoBadFlag,
    dryRun: true,
    treeEquivalence: 'yes',
  });
  assert.equal(apiInvalid.ok, false);
  assert.equal(apiInvalid.exitCode, 2);
});

test('E2E: sp verify run + git amend/empty commit passes with --tree-equivalence and fails E07_STALE_EVIDENCE when omitted', (t) => {
  const seedRepo = (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { answer } from './src/app.mjs';\nassert.equal(answer, 42);\nconsole.log(JSON.stringify({ verdict: 'PASS' }));\n",
      'utf8',
    );
  };

  // Scenario 1: Contract initialized WITH --tree-equivalence passes after tree-preserving amend & empty commit
  const eqRepo = makeTempGitRepo(seedRepo, { t, prefix: 'sp-v110-e2e-eq-' });
  const eqContractPath = path.join(eqRepo, '.stackpowers', 'contract.json');
  const eqReceiptPath = path.join(eqRepo, '.stackpowers', 'runs', 'receipt.json');

  const eqInit = runSp([
    'contract', 'init',
    '--prompt', 'Fix answer calculation in src/app.mjs',
    '--repo', eqRepo,
    '--allow-paths', 'src/**',
    '--driver', 'node verify.mjs',
    '--tree-equivalence',
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqInit.status, 0, eqInit.stdout + eqInit.stderr);
  assert.equal(eqInit.json.contract.verification.tree_equivalence, true);

  const head1 = gitHeadSha(eqRepo);
  const tree1 = resolveGitTreeSha(eqRepo, head1);
  assert.match(tree1 || '', /^[0-9a-f]{40}$/);

  const eqVerify = runSp([
    'verify', 'run',
    '--contract', eqContractPath,
    '--repo', eqRepo,
    '--out', eqReceiptPath,
    '--actor', 'verifier-ind',
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqVerify.status, 0, eqVerify.stdout + eqVerify.stderr);
  assert.equal(eqVerify.json.verdict, 'PASS');
  assert.equal(eqVerify.json.receipt.artifact.kind, 'git-commit');
  assert.equal(eqVerify.json.receipt.artifact.identity, head1);
  assert.equal(eqVerify.json.receipt.artifact.tree_sha, tree1);

  // Amend commit message only: HEAD SHA changes, HEAD^{tree} stays identical
  git(eqRepo, ['commit', '--amend', '-m', 'chore: reword commit message preserving tree']);
  const amendedHead = gitHeadSha(eqRepo);
  assert.notEqual(amendedHead, head1);
  assert.equal(resolveGitTreeSha(eqRepo, amendedHead), tree1);

  const eqFreshAmend = runSp([
    'evidence', 'check-freshness',
    '--receipt', eqReceiptPath,
    '--contract', eqContractPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqFreshAmend.status, 0, eqFreshAmend.stdout + eqFreshAmend.stderr);
  assert.equal(eqFreshAmend.json.fresh, true);
  assert.equal(eqFreshAmend.json.tree_equivalence, true);

  const eqGateAmend = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateAmend.status, 0, eqGateAmend.stdout + eqGateAmend.stderr);
  assert.equal(eqGateAmend.json.verdict, 'PASS');

  // Empty commit also preserves HEAD^{tree}
  git(eqRepo, ['commit', '--allow-empty', '-m', 'chore: empty commit preserving tree']);
  const emptyHead = gitHeadSha(eqRepo);
  assert.notEqual(emptyHead, amendedHead);
  assert.equal(resolveGitTreeSha(eqRepo, emptyHead), tree1);

  const eqGateEmpty = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateEmpty.status, 0, eqGateEmpty.stdout + eqGateEmpty.stderr);
  assert.equal(eqGateEmpty.json.verdict, 'PASS');

  // Content change mutates HEAD^{tree} -> must STILL fail E07_STALE_EVIDENCE
  fs.writeFileSync(path.join(eqRepo, 'src', 'app.mjs'), 'export const answer = 43;\n', 'utf8');
  git(eqRepo, ['add', 'src/app.mjs']);
  git(eqRepo, ['commit', '-m', 'feat: mutate tree content']);
  assert.notEqual(resolveGitTreeSha(eqRepo, 'HEAD'), tree1);

  const eqGateChanged = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateChanged.status, 1, eqGateChanged.stdout + eqGateChanged.stderr);
  assert.equal(eqGateChanged.json.verdict, 'FAIL');
  assert.ok(
    eqGateChanged.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'),
    JSON.stringify(eqGateChanged.json),
  );

  // Scenario 2: Default contract (tree_equivalence omitted) fails E07_STALE_EVIDENCE on identical tree_sha amend
  const strictRepo = makeTempGitRepo(seedRepo, { t, prefix: 'sp-v110-e2e-strict-' });
  const strictContractPath = path.join(strictRepo, '.stackpowers', 'contract.json');
  const strictReceiptPath = path.join(strictRepo, '.stackpowers', 'runs', 'receipt.json');

  const strictInit = runSp([
    'contract', 'init',
    '--prompt', 'Fix answer calculation in src/app.mjs',
    '--repo', strictRepo,
    '--allow-paths', 'src/**',
    '--driver', 'node verify.mjs',
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictInit.status, 0, strictInit.stdout + strictInit.stderr);
  assert.equal(Object.hasOwn(strictInit.json.contract.verification, 'tree_equivalence'), false);

  const strictHead1 = gitHeadSha(strictRepo);
  const strictTree1 = resolveGitTreeSha(strictRepo, strictHead1);

  const strictVerify = runSp([
    'verify', 'run',
    '--contract', strictContractPath,
    '--repo', strictRepo,
    '--out', strictReceiptPath,
    '--actor', 'verifier-ind',
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictVerify.status, 0, strictVerify.stdout + strictVerify.stderr);
  assert.equal(strictVerify.json.verdict, 'PASS');
  assert.equal(strictVerify.json.receipt.artifact.tree_sha, strictTree1);

  git(strictRepo, ['commit', '--amend', '-m', 'chore: reword commit message without opt-in']);
  assert.notEqual(gitHeadSha(strictRepo), strictHead1);
  assert.equal(resolveGitTreeSha(strictRepo, 'HEAD'), strictTree1);

  const strictFresh = runSp([
    'evidence', 'check-freshness',
    '--receipt', strictReceiptPath,
    '--contract', strictContractPath,
    '--repo', strictRepo,
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictFresh.status, 1, strictFresh.stdout + strictFresh.stderr);
  assert.equal(strictFresh.json.fresh, false);
  assert.equal(strictFresh.json.code, 'E07');

  const strictGate = runSp([
    'gate', 'evaluate',
    '--contract', strictContractPath,
    '--receipt', strictReceiptPath,
    '--repo', strictRepo,
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictGate.status, 1, strictGate.stdout + strictGate.stderr);
  assert.equal(strictGate.json.verdict, 'FAIL');
  assert.ok(
    strictGate.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'),
    JSON.stringify(strictGate.json),
  );
});
}

// ============================================================================
// Section: m-v040-blob-store.test.mjs
// ============================================================================
{
const GH_TOKEN = `ghp_${'A1b2C3d4'.repeat(4)}`;

function bigOutput() {
  const line = 'x'.repeat(60) + '\n';
  return `${line.repeat(2200)}token=${GH_TOKEN}\n${line.repeat(2200)}FAILED: expected 1 got 2\n`;
}

test('storeBlob keeps full redacted bytes at a content address and returns a bounded tail', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const raw = bigOutput();
  assert.ok(Buffer.byteLength(raw) > 256 * 1024);

  const res = storeBlob(repo, raw);
  assert.match(res.blob_sha256, /^[a-f0-9]{64}$/);
  assert.equal(res.blob_path, `.stackpowers/runs/blobs/${res.blob_sha256}.log`);
  assert.equal(res.reused, false);

  const stored = fs.readFileSync(path.join(repo, res.blob_path));
  assert.equal(stored.length, res.bytes);
  assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), res.blob_sha256);
  const text = stored.toString('utf8');
  assert.equal(text.includes(GH_TOKEN), false, 'secret must be scrubbed before write');
  assert.match(text, /<REDACTED_GH_TOKEN>/);
  assert.equal(text, raw.replace(GH_TOKEN, '<REDACTED_GH_TOKEN>'), 'every other byte is preserved');

  assert.ok(Buffer.byteLength(res.excerpt) <= EXCERPT_MAX_BYTES);
  assert.match(res.excerpt, /FAILED: expected 1 got 2\n$/);
});

test('storeBlob deduplicates identical output without growing the store', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-dup-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const first = storeBlob(repo, bigOutput());
  const dir = path.join(repo, '.stackpowers', 'runs', 'blobs');
  const before = fs.readdirSync(dir);
  const mtime = fs.statSync(path.join(repo, first.blob_path)).mtimeMs;

  const second = storeBlob(repo, Buffer.from(bigOutput(), 'utf8'));
  assert.equal(second.reused, true);
  assert.equal(second.blob_sha256, first.blob_sha256);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal(fs.statSync(path.join(repo, first.blob_path)).mtimeMs, mtime);
});

test('storeBlob hashes the redacted text, so differing secrets share one blob', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-sec-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const a = storeBlob(repo, `auth ${GH_TOKEN}\n`);
  const b = storeBlob(repo, `auth ghp_${'Z9y8X7w6'.repeat(4)}\n`);
  assert.equal(a.blob_sha256, b.blob_sha256);
  assert.equal(b.reused, true);
});

test('tailExcerpt never splits a multi-byte character', () => {
  const text = 'é'.repeat(5000);
  const tail = tailExcerpt(text, 4095);
  assert.ok(Buffer.byteLength(tail) <= 4095);
  assert.equal(tail.includes('\uFFFD'), false);
  assert.equal(tailExcerpt('short'), 'short');
});

test('storeBlob rejects a missing repository directory', () => {
  assert.throws(() => storeBlob('', 'x'), TypeError);
  assert.throws(() => storeBlob(null, 'x'), TypeError);
});

test('sp verify run offloads 256 KB output into a redacted deduplicated blob with bounded receipt/JSON', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-e2e-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  const contract = {
    id: 'blob-e2e',
    revision: 1,
    intent: 'verify bounded blob offloading',
    goal: 'verify bounded blob offloading',
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['**'] },
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(repo, 'verify', 'noisy.mjs'),
    `const tok = 'ghp_' + 'A1b2C3d4'.repeat(4);\nprocess.stdout.write('line-'.repeat(55000) + 'secret=' + tok + '\\nTAIL_MARKER_OK\\n');\nprocess.exitCode = 1;\n`,
    'utf8',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  const spBin = path.resolve('bin/sp.mjs');
  const runOnce = (outName) => {
    const outPath = path.join(repo, '.stackpowers', outName);
    let rawStdout = '';
    let status = 0;
    try {
      rawStdout = execFileSync(process.execPath, [spBin, 'verify', 'run', '--repo', repo, '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--driver', 'verify/noisy.mjs', '--out', outPath, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      status = err.status ?? 1;
      rawStdout = String(err.stdout || '');
    }
    return { status, rawStdout, json: JSON.parse(rawStdout), receiptRaw: fs.readFileSync(outPath, 'utf8') };
  };

  const r1 = runOnce('r1.receipt.json');
  assert.equal(r1.status, 1);
  assert.ok(Buffer.byteLength(r1.rawStdout, 'utf8') < 8 * 1024, `CLI JSON too large: ${Buffer.byteLength(r1.rawStdout, 'utf8')}`);
  assert.ok(Buffer.byteLength(r1.receiptRaw, 'utf8') < 8 * 1024, `Receipt too large: ${Buffer.byteLength(r1.receiptRaw, 'utf8')}`);
  const receipt = JSON.parse(r1.receiptRaw);
  assert.match(receipt.blob_sha256, /^[0-9a-f]{64}$/);
  assert.equal(receipt.blob_path, `.stackpowers/runs/blobs/${receipt.blob_sha256}.log`);
  assert.match(receipt.failure_excerpt, /TAIL_MARKER_OK/);
  assert.equal(receipt.failure_excerpt.includes(GH_TOKEN), false);
  const blobContent = fs.readFileSync(path.join(repo, receipt.blob_path), 'utf8');
  assert.ok(Buffer.byteLength(blobContent, 'utf8') > 256 * 1024);
  assert.equal(blobContent.includes(GH_TOKEN), false);
  assert.match(blobContent, /<REDACTED_GH_TOKEN>/);

  const blobDir = path.join(repo, '.stackpowers', 'runs', 'blobs');
  const beforeFiles = fs.readdirSync(blobDir);
  const r2 = runOnce('r2.receipt.json');
  assert.equal(r2.json.blob_sha256, receipt.blob_sha256);
  assert.deepEqual(fs.readdirSync(blobDir), beforeFiles);
});

test('storeBlob handles 256 KB single-line dashed output in linear time and still redacts URL credentials', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-redos-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const start = Date.now();
  const payload = `${'line-'.repeat(55000)} https://alice:s3cr3t@example.com/path\n`;
  const res = storeBlob(repo, payload);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2000, `Expected linear-time redaction (<2000ms), took ${elapsed}ms`);
  const stored = fs.readFileSync(path.join(repo, res.blob_path), 'utf8');
  assert.equal(stored.includes('alice:s3cr3t'), false);
  assert.match(stored, /https:\/\/<REDACTED_USER>:<REDACTED_PASS>@example\.com\/path/);

  // containsRawCredentials must also stay linear-time on 50k chars and catch empty-user URIs.
  const credStart = Date.now();
  assert.equal(containsRawCredentials('a'.repeat(50000)), false);
  assert.ok(Date.now() - credStart < 500, 'containsRawCredentials must be linear-time');
  assert.equal(containsRawCredentials('redis://:s3cr3t@localhost:6379'), true);
  const redisRes = storeBlob(repo, 'redis://:s3cr3t@localhost:6379\n');
  assert.equal(redisRes.excerpt.includes('s3cr3t'), false);
  assert.match(redisRes.excerpt, /redis:\/\/<REDACTED_USER>:<REDACTED_PASS>@localhost:6379/);
});
}

// ============================================================================
// Section: m-store-lock.test.mjs
// ============================================================================
{
test('store-lock: sanitizeSecrets scrubs API keys, tokens, credentials, and home paths', () => {
  const dirty = [
    'key=sk-proj-1234567890abcdef123456',
    'gh=ghp_1234567890abcdef123456',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
    'url=https://admin:s3cr3tPass@db.internal:5432/app',
    'win=C:\\Users\\alice\\secret\\file.txt',
    'nix=/home/bob/secret/file.txt',
  ].join(' ');
  const clean = sanitizeSecrets(dirty);
  assert.doesNotMatch(clean, /sk-proj-/);
  assert.doesNotMatch(clean, /ghp_/);
  assert.doesNotMatch(clean, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(clean, /eyJhbGciOi/);
  assert.doesNotMatch(clean, /s3cr3tPass/);
  assert.doesNotMatch(clean, /alice|bob/);
  assert.match(clean, /<REDACTED_KEY>/);
  assert.match(clean, /<REDACTED_GH_TOKEN>/);
  assert.match(clean, /<REDACTED_AWS_KEY>/);
  assert.match(clean, /Bearer <REDACTED_TOKEN>/);
  assert.match(clean, /<REDACTED_USER>:<REDACTED_PASS>@/);
  assert.match(clean, /<USER_HOME>/);

  const obj = sanitizeObjectSecrets({
    api_key: 'top-secret',
    nested: { authorization: 'Bearer abcdef123456789012', note: 'token sk-1234567890abcdef1234' },
  });
  assert.equal(obj.api_key, '<REDACTED>');
  assert.equal(obj.nested.authorization, '<REDACTED>');
  assert.equal(obj.nested.note, 'token <REDACTED_KEY>');
});

test('store-lock: updateJsonAtomicSync enforces graph_revision optimistic concurrency', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-store-lock-'));
  try {
    const jsonPath = path.join(tmp, 'task-graph.json');
    writeJsonAtomicSync(jsonPath, { graph_id: 'g1', graph_revision: 1, nodes: [] });

    const updated = updateJsonAtomicSync(
      jsonPath,
      (doc) => ({ ...doc, nodes: [{ id: 't1' }] }),
      { expectedRevision: 1 },
    );
    assert.equal(updated.graph_revision, 2);
    assert.equal(updated.nodes.length, 1);

    assert.throws(
      () =>
        updateJsonAtomicSync(jsonPath, (doc) => doc, {
          expectedRevision: 1,
        }),
      (err) => err?.code === 'REVISION_CONFLICT' && err.expectedRevision === 1 && err.actualRevision === 2,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: withFileLock reclaims stale lock from dead PID atomically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stale-lock-'));
  try {
    const lockPath = path.join(tmp, 'test.lock');
    // Dead PID + expired lease
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, nonce: 'dead-nonce', acquired_at: Date.now() - 60_000 }),
      'utf8',
    );

    const val = await withFileLock(lockPath, async () => 'acquired-ok', { leaseMs: 1000, timeoutMs: 3000 });
    assert.equal(val, 'acquired-ok');
    assert.equal(fs.existsSync(lockPath), false);

    const syncVal = withFileLockSync(lockPath, () => 'sync-ok', { leaseMs: 1000, timeoutMs: 3000 });
    assert.equal(syncVal, 'sync-ok');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: appendNdjsonAtomicSync recovers truncated tail and keeps monotonic seq', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-ndjson-'));
  try {
    const ledger = path.join(tmp, 'dispatch-ledger.jsonl');
    // Simulate a crash leaving a partial JSON line at EOF without trailing newline
    fs.writeFileSync(
      ledger,
      '{"seq":1,"ts":"2026-01-01T00:00:00Z","kind":"NOTE","summary":"ok"}\n{"seq":2,"ts":"broken',
      'utf8',
    );

    const r2 = appendNdjsonAtomicSync(ledger, {
      kind: 'WORKER_FINISHED',
      summary: 'leaked sk-1234567890abcdef123456',
    });
    assert.equal(r2.seq, 2);
    assert.doesNotMatch(r2.summary, /sk-123456/);
    assert.match(r2.summary, /<REDACTED_KEY>/);

    const r3 = appendNdjsonAtomicSync(ledger, { kind: 'T0_GATE_PASS', summary: 'clean' });
    assert.equal(r3.seq, 3);

    const parsed = readNdjsonSafe(ledger);
    assert.equal(parsed.corruptLines, 0);
    assert.equal(parsed.lastSeq, 3);
    assert.equal(parsed.records.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: dead-PID file lock is reclaimed immediately before lease timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-dead-pid-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'state.lock');

  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(deadChild.status, 0);
  const deadPid = deadChild.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, nonce: 'crashed-holder', acquired_at: Date.now() }),
    'utf8',
  );

  const t0 = Date.now();
  const res = await withFileLock(lockPath, async () => 'reclaimed', { leaseMs: 30_000, timeoutMs: 2_000 });
  assert.equal(res, 'reclaimed');
  assert.ok(Date.now() - t0 < 1500, 'Dead-PID lock should be reclaimed well before timeout');
  assert.equal(fs.existsSync(lockPath), false);
});

test('store-lock: copyFileAtomicExclSync rejects conflicting bytes and credential detectors exclude secrets without false-flagging home paths', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-copy-excl-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const src = path.join(scratch, 'src.txt');
  const dst = path.join(scratch, 'dst.txt');
  fs.writeFileSync(src, 'payload-A');
  fs.writeFileSync(dst, 'payload-B');
  assert.throws(() => copyFileAtomicExclSync(src, dst), (err) => err?.code === 'EVIDENCE_CONFLICT');
  assert.equal(fs.readFileSync(dst, 'utf8'), 'payload-B');

  assert.equal(containsRawCredentials('cwd=C:\\Users\\alice\\AppData\\Local\\Temp\\wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('cwd=/Users/alice/tmp/wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('token=sk-proj-1234567890abcdef123456'), true);
  assert.equal(containsRawCredentials('ghp_1234567890abcdef1234'), true);
  assert.equal(containsRawCredentials('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload12345678.sig12345678'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/prod.key'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/credentials.json'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/verify.log'), false);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env.example'), false);
});
}
