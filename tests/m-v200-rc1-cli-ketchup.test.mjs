import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../tools/lib/cli/helpers.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import {
  checkMarkdownLinks,
  extractMarkdownHeadingSlugs,
  extractMarkdownLinks,
  slugifyHeading,
} from '../tools/lib/manifest/links.mjs';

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
