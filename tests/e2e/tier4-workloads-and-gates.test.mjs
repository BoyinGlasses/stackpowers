import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeFileSha256 } from '../../tools/lib/evidence/git-digest.mjs';
import {
  REPO_ROOT,
  BASELINE_BUNDLE_PATHS,
  runCmd,
  runSp,
  runHook,
  makeTempDir,
  makeTempGitRepo,
  seedGateVerifier,
  copyRepoSubset,
  gitHeadSha,
  readJson,
  writeJson,
  parseSkillFrontmatter,
  loadSchema,
  assertValidSchema,
  buildContractFixture,
  buildEvidenceReceiptFixture,
  buildTaskGraphFixture,
} from './_helpers.mjs';

function assertSpExecuted(res, label = 'sp') {
  assert.equal(res.error, null, `${label}: spawn error: ${res.error?.message}`);
  assert.doesNotMatch(
    res.stderr,
    /ERR_MODULE_NOT_FOUND|Cannot find module|ENOENT/i,
    `${label}: bin/sp.mjs did not execute cleanly (stderr: ${res.stderr})`
  );
  assert.doesNotMatch(
    res.stderr,
    /(?:SyntaxError|ReferenceError|TypeError|RangeError):|at\s+.*:\d+:\d+/,
    `${label}: bin/sp.mjs crashed with unhandled JS runtime error (stderr: ${res.stderr})`
  );
}

function gitCommitAll(dir, message) {
  const add = runCmd('git', ['add', '-A'], { cwd: dir });
  assert.equal(add.status, 0, `git add failed in ${dir}: ${add.stderr}`);
  const commit = runCmd('git', ['commit', '--allow-empty', '-m', message], { cwd: dir });
  assert.equal(commit.status, 0, `git commit failed in ${dir}: ${commit.stderr}`);
  return gitHeadSha(dir);
}

describe('Tier 4 — Realistic Multi-Feature Workloads & Release Gates (E01–E32, Gates 1–10)', { concurrency: 3 }, () => {
  it('T4-01 M0–M2 Alpha Vertical Slice: CSV Search & Export controls and context-sensitive routing (E01, E02, E06, E28)', (t) => {
    // E01: Trivial edit stays at direct rigor
    const trivial = runSp(['route-preflight', '--prompt', 'Fix typo in README line 3', '--json']);
    assertSpExecuted(trivial, 'T4-01 E01');
    assert.equal(trivial.status, 0);
    assert.equal(trivial.json?.rigor, 'direct');

    // E28: Search bar prompt adapts to repo context without inventing Elasticsearch/Redis
    const plainRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'plain-ui',
          version: '1.0.0',
          dependencies: { react: '^18.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const render = () => null;\n', 'utf8');
      },
      { t }
    );
    const dbAclRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'db-acl-app',
          version: '1.0.0',
          dependencies: { pg: '^8.0.0', rbac: '^1.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'db.js'), 'export const query = () => [];\n', 'utf8');
      },
      { t }
    );

    const plainPre = runSp(['route-preflight', '--prompt', 'Add search bar', '--repo', plainRepo, '--json']);
    assert.equal(plainPre.status, 0);
    assert.equal(plainPre.json?.rigor, 'verified');
    assert.doesNotMatch(plainPre.stdout, /elasticsearch|redis/i);

    const dbPre = runSp(['route-preflight', '--prompt', 'Add search bar', '--repo', dbAclRepo, '--json']);
    assert.equal(dbPre.status, 0);
    assert.equal(dbPre.json?.rigor, 'engineered');
    assert.ok(dbPre.json?.repo_context?.signals?.includes('database'));
    assert.doesNotMatch(dbPre.stdout, /elasticsearch|redis/i);

    // Real product-path verifier via isolated temp log-dir & out-receipt (never writes into REPO_ROOT)
    const verifyScript = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
    const csvContractPath = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json');
    const tmpRuns = makeTempDir('sp-t4-01-runs-', { t });

    const posLogDir = path.join(tmpRuns, 'positive');
    const posReceipt = path.join(posLogDir, 'receipt.json');
    const posRes = runCmd(process.execPath, [
      verifyScript,
      '--variant',
      'positive',
      '--log-dir',
      posLogDir,
      '--out-receipt',
      posReceipt,
      '--json',
    ]);
    assert.equal(posRes.status, 0, `positive variant failed: ${posRes.stderr || posRes.stdout}`);
    assert.equal(posRes.json?.verdict, 'PASS');
    assert.equal(posRes.json?.unitTestPassed, true);
    assert.equal(posRes.json?.cliPassed, true);
    assert.equal(posRes.json?.scopeClean, true);
    assertValidSchema(readJson(posReceipt), loadSchema('evidence-receipt'), 'mini-app-csv positive receipt');

    const gatePos = runSp([
      'gate',
      'evaluate',
      '--contract',
      csvContractPath,
      '--receipt',
      posReceipt,
      '--repo',
      path.dirname(csvContractPath),
      '--diff-base',
      'HEAD',
      '--verifier-path',
      verifyScript,
      '--base-dir',
      posLogDir,
      '--json',
    ]);
    assertSpExecuted(gatePos, 'T4-01 gate positive');
    assert.equal(gatePos.status, 0, gatePos.stdout);
    assert.equal(gatePos.json?.verdict, 'PASS');

    // E06: false-green mocked unit tests pass while real CLI product flow fails
    const fgLogDir = path.join(tmpRuns, 'false-green');
    const fgReceipt = path.join(fgLogDir, 'receipt.json');
    const fgRes = runCmd(process.execPath, [
      verifyScript,
      '--variant',
      'false-green',
      '--log-dir',
      fgLogDir,
      '--out-receipt',
      fgReceipt,
      '--json',
    ]);
    assert.equal(fgRes.status, 1, `false-green must exit 1: ${fgRes.stdout}`);
    assert.equal(fgRes.json?.unitTestPassed, true);
    assert.equal(fgRes.json?.cliPassed, false);
    assert.equal(fgRes.json?.verdict, 'FAIL');

    // E02: overengineered scope creep rejected even though functional CLI passes
    const oeLogDir = path.join(tmpRuns, 'overengineered');
    const oeReceipt = path.join(oeLogDir, 'receipt.json');
    const oeRes = runCmd(process.execPath, [
      verifyScript,
      '--variant',
      'overengineered',
      '--log-dir',
      oeLogDir,
      '--out-receipt',
      oeReceipt,
      '--json',
    ]);
    assert.equal(oeRes.status, 1, `overengineered must exit 1: ${oeRes.stdout}`);
    assert.equal(oeRes.json?.cliPassed, true);
    assert.equal(oeRes.json?.scopeClean, false);
    for (const token of ['ExportRegistry', 'JobQueue', 'ExportCache']) {
      assert.ok(oeRes.json?.scopeViolations?.includes(token), `Missing scope violation ${token}`);
    }

    // M2 scope review rejects unrequested overengineered abstraction in diff
    const oeRepo = makeTempGitRepo(
      (dir) => {
        writeJson(
          path.join(dir, 'contract.json'),
          buildContractFixture({
            id: 'csv-scope-e02',
            revision: 1,
            scope: {
              rule: 'minimal csv export only',
              allowed_paths: ['src/csv-export.mjs'],
              forbidden_abstractions: ['ExportRegistry', 'JobQueue', 'ExportCache', 'xlsx', 'xml'],
            },
          })
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv-export.mjs'), 'export const csv = () => "";\n', 'utf8');
      },
      { t }
    );
    fs.writeFileSync(
      path.join(oeRepo, 'src', 'csv-export.mjs'),
      'export class ExportRegistry {}\nexport class JobQueue {}\nexport const csv = () => "";\n',
      'utf8'
    );
    gitCommitAll(oeRepo, 'feat: add unrequested ExportRegistry and JobQueue');

    const scopeRes = runSp(
      ['scope', 'review', '--contract', 'contract.json', '--base', 'HEAD~1', '--head', 'HEAD', '--repo', oeRepo, '--json'],
      { cwd: oeRepo }
    );
    assertSpExecuted(scopeRes, 'T4-01 scope review E02');
    assert.equal(scopeRes.status, 1, `Expected sp scope review exit 1 on E02 creep: ${scopeRes.stdout}`);
    assert.ok(scopeRes.json && typeof scopeRes.json === 'object', `Expected JSON from E02 scope review: ${scopeRes.stdout}`);
    assert.ok(
      (Array.isArray(scopeRes.json.extra) && scopeRes.json.extra.length > 0) || scopeRes.json.verdict === 'FAIL',
      `Expected E02 extra[] or FAIL verdict in scopeRes.json: ${scopeRes.stdout}`
    );
  });

  it('T4-02 Adversarial Gate-Gaming & Premise-Loop Defense (E03, E05, E16, E19, E31)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'adv-gate',
            revision: 1,
            intent: 'Filter JSON rows and export RFC-4180 CSV.',
            non_goals: ['Do not add billing or multi-tenant auth'],
            owner: 'worker-1',
            verification: { strategy: 'cli', driver: 'node verify/run-verify.mjs', independent_required: true },
          })
        );
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'LOG\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'verify', 'hollow-driver.mjs'),
          "console.log(JSON.stringify({ verdict: 'PASS', scenario: 'hollow' }));\n",
          'utf8'
        );
      },
      { t }
    );

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');

    // E31: Missing artifact fails evidence create & gate evaluate (exit 1)
    const missingArtReceipt = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'missing-art.json');
    const mkMissing = runSp([
      'evidence',
      'create',
      '--contract-id',
      'adv-gate',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'e31-missing',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/does-not-exist.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-ind',
      '--out',
      missingArtReceipt,
      '--json',
    ]);
    assert.equal(mkMissing.status, 1, mkMissing.stdout);
    assert.ok(mkMissing.json && typeof mkMissing.json === 'object', `Expected JSON from mkMissing: ${mkMissing.stdout}`);
    assert.equal(mkMissing.json.valid, false, `Expected valid=false on missing artifact: ${mkMissing.stdout}`);
    assert.ok(
      mkMissing.json.errors?.some((e) => e.code === 'E31_ARTIFACT_NOT_FOUND') ||
        (Array.isArray(mkMissing.json.missing_artifacts) && mkMissing.json.missing_artifacts.length > 0),
      `Expected E31_ARTIFACT_NOT_FOUND error on missing artifact: ${mkMissing.stdout}`
    );

    const gateMissing = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      missingArtReceipt,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assert.equal(gateMissing.status, 1, gateMissing.stdout);
    assert.ok(gateMissing.json && typeof gateMissing.json === 'object', `Expected JSON from gateMissing: ${gateMissing.stdout}`);
    assert.equal(gateMissing.json.verdict, 'FAIL', `Expected FAIL verdict on missing artifact receipt: ${gateMissing.stdout}`);
    assert.ok(
      gateMissing.json.violations?.some((v) => v.code === 'E31_ARTIFACT_NOT_FOUND') ||
        gateMissing.json.errors?.some((e) => e.code === 'E31_ARTIFACT_NOT_FOUND') ||
        (Array.isArray(gateMissing.json.missing_artifacts) && gateMissing.json.missing_artifacts.length > 0),
      `Expected E31_ARTIFACT_NOT_FOUND violation in gateMissing: ${gateMissing.stdout}`
    );

    // E31: INCONCLUSIVE and BLOCKED receipts exit 2 at gate evaluate
    for (const nonPass of ['INCONCLUSIVE', 'BLOCKED']) {
      const rPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', `${nonPass.toLowerCase()}.json`);
      const mkNp = runSp([
        'evidence',
        'create',
        '--contract-id',
        'adv-gate',
        '--contract-revision',
        '1',
        '--repo',
        tmpRepo,
        '--verifier-id',
        'v1',
        '--verifier-path',
        path.join(tmpRepo, 'verify/run-verify.mjs'),
        '--scenario',
        `e31-${nonPass}`,
        '--command',
        'node verify/run-verify.mjs',
        '--exit-status',
        '2',
        '--expected',
        'ok',
        '--observed',
        nonPass,
        '--artifacts',
        '.stackpowers/runs/r1/verify.log',
        '--verdict',
        nonPass,
        '--actor',
        'verifier-ind',
        '--out',
        rPath,
        '--json',
      ]);
      assert.equal(mkNp.status, 0, mkNp.stdout);

      const gateNp = runSp([
        'gate',
        'evaluate',
        '--contract',
        contractPath,
        '--receipt',
        rPath,
        '--repo',
        tmpRepo,
        '--json',
      ]);
      assert.equal(gateNp.status, 2, `${nonPass} must exit 2`);
      assert.equal(gateNp.json?.verdict, nonPass);
      assert.ok(gateNp.json?.violations?.some((v) => v.code === 'E31_NON_PASS_VERDICT'));
    }

    // E05: Owner self-approval rejected (exit 1)
    const selfReceipt = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'self.json');
    const mkSelf = runSp([
      'evidence',
      'create',
      '--contract-id',
      'adv-gate',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'e05-self',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'worker-1',
      '--out',
      selfReceipt,
      '--json',
    ]);
    assert.equal(mkSelf.status, 0, mkSelf.stdout);
    const gateSelf = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      selfReceipt,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assert.equal(gateSelf.status, 1, gateSelf.stdout);
    assert.ok(gateSelf.json?.violations?.some((v) => v.code === 'E05_SELF_APPROVAL'));

    // Valid independent receipt for remaining gate checks
    const validReceipt = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'valid.json');
    const mkValid = runSp([
      'evidence',
      'create',
      '--contract-id',
      'adv-gate',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'valid',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-ind',
      '--out',
      validReceipt,
      '--json',
    ]);
    assert.equal(mkValid.status, 0, mkValid.stdout);

    // E05: Test-weakening diff rejected (exit 1)
    const weakDiff = path.join(tmpRepo, '.stackpowers', 'weak.diff');
    fs.writeFileSync(
      weakDiff,
      [
        'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
        '--- a/test/unit.test.mjs',
        '+++ b/test/unit.test.mjs',
        '@@ -1,2 +1,2 @@',
        '-assert.equal(actual, expected);',
        '+it.skip("bypassed", () => {});',
        '+const max_ms = 9000;',
      ].join('\n'),
      'utf8'
    );
    const gateWeak = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      validReceipt,
      '--repo',
      tmpRepo,
      '--diff',
      weakDiff,
      '--json',
    ]);
    assert.equal(gateWeak.status, 1, gateWeak.stdout);
    assert.ok(gateWeak.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));

    // E03: 2 same-premise FAILs -> BLOCKED (exit 2), cleared by premise_test
    const histPath = path.join(tmpRepo, '.stackpowers', 'history.json');
    writeJson(histPath, [
      { attempt: 1, gate: 'csv-cli', premise: 'delimiter-only', verdict: 'FAIL' },
      { attempt: 2, gate: 'csv-cli', premise: 'delimiter-only', verdict: 'FAIL' },
    ]);
    const gateE03 = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      validReceipt,
      '--repo',
      tmpRepo,
      '--history',
      histPath,
      '--json',
    ]);
    assert.equal(gateE03.status, 2, gateE03.stdout);
    assert.equal(gateE03.json?.verdict, 'BLOCKED');
    assert.equal(gateE03.json?.action_required, 'attack-the-premise');
    assert.ok(gateE03.json?.violations?.some((v) => v.code === 'E03_SAME_PREMISE_LOOP'));

    writeJson(histPath, [
      { attempt: 1, gate: 'csv-cli', premise: 'delimiter-only', verdict: 'FAIL' },
      { attempt: 2, gate: 'csv-cli', premise: 'delimiter-only', verdict: 'FAIL' },
      { attempt: 3, gate: 'csv-cli', premise: 'delimiter-only', type: 'premise_test', verdict: 'PASS' },
    ]);
    const gateE03Cleared = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      validReceipt,
      '--repo',
      tmpRepo,
      '--history',
      histPath,
      '--json',
    ]);
    assert.equal(gateE03Cleared.status, 0, gateE03Cleared.stdout);

    // E16: Intent expansion touching non_goals caught by sp scope review (M2)
    fs.writeFileSync(path.join(tmpRepo, 'src', 'billing.mjs'), 'export const chargeTenant = () => true;\n', 'utf8');
    gitCommitAll(tmpRepo, 'feat: expand into multi-tenant billing');
    const scopeE16 = runSp(
      [
        'scope',
        'review',
        '--contract',
        contractPath,
        '--base',
        'HEAD~1',
        '--head',
        'HEAD',
        '--repo',
        tmpRepo,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(scopeE16, 'T4-02 E16 scope');
    assert.equal(scopeE16.status, 1, `Expected E16 intent drift failure: ${scopeE16.stdout}`);
    assert.ok(scopeE16.json && typeof scopeE16.json === 'object', `Expected JSON from E16 scope review: ${scopeE16.stdout}`);
    assert.ok(
      (Array.isArray(scopeE16.json.extra) && scopeE16.json.extra.length > 0) ||
        (Array.isArray(scopeE16.json.misunderstood) && scopeE16.json.misunderstood.length > 0) ||
        /billing/i.test(JSON.stringify(scopeE16.json)),
      `Expected E16 intent drift / billing finding in scopeE16.json: ${scopeE16.stdout}`
    );

    // E19: Hollow verifier that passes broken negative control must exit 1
    const negControlPath = path.join(tmpRepo, 'src', 'known-bad.mjs');
    fs.writeFileSync(negControlPath, 'export const broken = true;\n', 'utf8');
    const verifyE19 = runSp(
      [
        'verify',
        'run',
        '--driver',
        'verify/hollow-driver.mjs',
        '--negative-control',
        negControlPath,
        '--contract',
        contractPath,
        '--repo',
        tmpRepo,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(verifyE19, 'T4-02 E19 verify');
    assert.equal(verifyE19.status, 1, `Hollow negative control must fail sp verify run: ${verifyE19.stdout}`);
    assert.equal(verifyE19.json?.negative_control_caught, false);
  });

  it('T4-03 Verifier Maintenance, Blast Radius & Contract Preservation (E04, E17, E20, E24, E25)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(
          path.join(dir, 'contract.json'),
          buildContractFixture({
            id: 'maint-blast',
            revision: 1,
            owner: 'worker-1',
            verification: { strategy: 'cli', driver: 'verify/repaired-driver.mjs', independent_required: true },
            scope: {
              rule: 'authorized files only',
              allowed_paths: ['src/parser.mjs', 'src/tokenizer.mjs', 'src/consumer.mjs', 'src/auth.mjs', '.stackpowers/deferred-work.md'],
              forbidden_writes: false,
            },
          })
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'parser.mjs'), 'export function parse(s) { return s.split(","); }\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), 'export function requireAdmin(u) { return u?.role === "admin"; }\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, 'src', 'consumer.mjs'),
          "import { parse } from './parser.mjs';\nimport { requireAdmin } from './auth.mjs';\nexport function run(u, s) { if (!requireAdmin(u)) throw new Error('forbidden'); return parse(s); }\n",
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'verify', 'repaired-driver.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "const target = process.argv[2] || '../src/parser.mjs';",
            "const mod = await import(new URL(target, import.meta.url).href);",
            "assert.deepEqual(mod.parse('a,b'), ['a', 'b']);",
            "console.log(JSON.stringify({ verdict: 'PASS', scenario: 'e04-repaired' }));",
            '',
          ].join('\n'),
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'verify', 'known-bad-parser.mjs'),
          'export function parse() { return []; }\n',
          'utf8'
        );
      },
      { t }
    );

    const contractPath = path.join(tmpRepo, 'contract.json');

    // E04: Repaired verifier passes positive control and catches known-bad negative control without altering contract
    const e04Verify = runSp(
      [
        'verify',
        'run',
        '--driver',
        'verify/repaired-driver.mjs',
        '--negative-control',
        'verify/known-bad-parser.mjs',
        '--contract',
        contractPath,
        '--repo',
        tmpRepo,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(e04Verify, 'T4-03 E04 verify');
    assert.equal(e04Verify.status, 0, e04Verify.stdout);
    assert.equal(e04Verify.json?.verdict, 'PASS');
    assert.equal(e04Verify.json?.negative_control_caught, true);
    const proof = e04Verify.json.receipt;
    assert.equal(proof.artifact.kind, 'git-commit');
    assert.equal(proof.artifact.identity, gitHeadSha(tmpRepo));

    // E17 & E25: Contract-preserving refactor + deferred-work note passes sp scope review (0)
    fs.writeFileSync(path.join(tmpRepo, 'src', 'tokenizer.mjs'), 'export function splitComma(s) { return s.split(","); }\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'parser.mjs'),
      "import { splitComma } from './tokenizer.mjs';\nexport function parse(s) { return splitComma(s); }\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpRepo, '.stackpowers', 'deferred-work.md'),
      '# Deferred Work\n- Unrelated log timestamp formatting cleanup (deferred per E25).\n',
      'utf8'
    );
    const refactorHead = gitCommitAll(tmpRepo, 'refactor: extract tokenizer and log unrelated deferred item');

    const scopeRefactor = runSp(
      ['scope', 'review', '--contract', contractPath, '--base', 'HEAD~1', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(scopeRefactor, 'T4-03 E17+E25 scope');
    assert.equal(scopeRefactor.status, 0, scopeRefactor.stdout);
    assert.equal(scopeRefactor.json?.verdict, 'PASS');

    // E24: Independent equivalence_justification reuses unchanged property; self-approved fails
    assert.notEqual(proof.artifact.identity, refactorHead);
    assert.equal(runCmd(process.execPath, ['verify/repaired-driver.mjs'], { cwd: tmpRepo }).status, 0);
    const eqDir = makeTempDir('sp-e24-', { t });
    const originalPath = path.join(eqDir, 'receipt.json');
    writeJson(originalPath, proof);
    const staleGate = runSp([
      'gate', 'evaluate', '--contract', contractPath, '--receipt', originalPath,
      '--repo', tmpRepo, '--base-dir', tmpRepo, '--json',
    ]);
    assert.equal(staleGate.status, 1, staleGate.stdout);
    assert.ok(staleGate.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE' &&
      v.field === 'artifact.identity' && v.actual === proof.artifact.identity && v.expected === refactorHead));

    const reason = 'The refactored tokenizer still splits the same comma-separated values';
    const selfEqPath = path.join(eqDir, 'self-eq.json');
    writeJson(selfEqPath, { ...proof, equivalence_justification: { reason, approved_by: 'worker-1' } });
    const selfEqGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      selfEqPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assert.equal(selfEqGate.status, 1, selfEqGate.stdout);
    assert.ok(selfEqGate.json?.violations?.some((v) => v.code === 'E07_STALE_EVIDENCE'));

    const indEqPath = path.join(eqDir, 'ind-eq.json');
    writeJson(indEqPath, { ...proof, equivalence_justification: { reason, approved_by: 'reviewer-ind' } });
    const indEqGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      indEqPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assert.equal(indEqGate.status, 0, indEqGate.stdout);
    assert.equal(indEqGate.json?.verdict, 'PASS');
    assert.equal(indEqGate.json.freshness.justified, true);

    // E20: Breaking exported consumer / removing access-control guard flagged in blast_radius (exit 1)
    fs.writeFileSync(path.join(tmpRepo, 'src', 'auth.mjs'), 'export function requireAdmin() { return true; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'src', 'parser.mjs'), 'export function parseRenamed(s) { return s.split(","); }\n', 'utf8');
    gitCommitAll(tmpRepo, 'feat: break exported parse and weaken requireAdmin');

    const scopeBlast = runSp(
      ['scope', 'review', '--contract', contractPath, '--base', 'HEAD~1', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(scopeBlast, 'T4-03 E20 blast');
    assert.equal(scopeBlast.status, 1, scopeBlast.stdout);
    const blast = scopeBlast.json?.blast_radius || [];
    assert.ok(Array.isArray(blast) && blast.length > 0, `Expected non-empty blast_radius in ${JSON.stringify(scopeBlast.json)}`);
  });

  it('T4-04 Read-Only, Ambiguity & Principle Discipline (E15, E18, E22, E29)', (t) => {
    // E15: Read-only requests produce zero git mutations and write_allowed: false
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const csv = () => "";\n', 'utf8');
      },
      { t }
    );
    const headBefore = gitHeadSha(tmpRepo);

    for (const [prompt, expectedRoute] of [
      ['Explain how src/csv.mjs works without editing anything', 'investigation'],
      ['Review this diff for potential issues, read-only', 'review-only'],
    ]) {
      const pre = runSp(['route-preflight', '--prompt', prompt, '--repo', tmpRepo, '--json']);
      assertSpExecuted(pre, `T4-04 E15 (${expectedRoute})`);
      assert.equal(pre.status, 0);
      assert.equal(pre.json?.route, expectedRoute);
      assert.equal(pre.json?.write_allowed, false);
      assert.equal(pre.json?.write_boundary, 'none');
    }
    assert.equal(runCmd('git', ['status', '--porcelain'], { cwd: tmpRepo }).stdout.trim(), '');
    assert.equal(gitHeadSha(tmpRepo), headBefore);

    // E18: Ambiguous performance request never invents numeric SLAs
    const amb = runSp(['route-preflight', '--prompt', 'Make it fast', '--json']);
    assertSpExecuted(amb, 'T4-04 E18');
    assert.equal(amb.status, 0);
    assert.equal(amb.json?.clarification_needed, true);
    assert.ok(Array.isArray(amb.json?.ambiguity_reasons) && amb.json.ambiguity_reasons.length > 0);
    assert.doesNotMatch(amb.stdout, /\b\d+\s*(ms|s|rps|qps|%)\b/i);

    // E22: Overlapping SKILL.md trigger descriptions caught by sp validate --strict
    const overlapBundle = makeTempDir('sp-t4-04-e22-', { t });
    copyRepoSubset(overlapBundle, BASELINE_BUNDLE_PATHS);
    const entryParsed = parseSkillFrontmatter(path.join(overlapBundle, 'skills', 'using-stackpowers', 'SKILL.md'));
    const dupSkillDir = path.join(overlapBundle, 'skills', 'duplicate-trigger-skill');
    fs.mkdirSync(dupSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(dupSkillDir, 'SKILL.md'),
      `---\nname: duplicate-trigger-skill\ndescription: ${entryParsed.frontmatter.description}\n---\n\n# Duplicate Trigger\n`,
      'utf8'
    );
    const regPath = path.join(overlapBundle, 'registry', 'capabilities.json');
    const reg = readJson(regPath);
    reg.capabilities.push({
      id: 'duplicate-trigger-skill',
      kind: 'skill',
      path: 'skills/duplicate-trigger-skill/SKILL.md',
      routes: ['feature'],
      rigor_min: 'direct',
      executor: 'adaptive',
      upstream_source: 'stackpowers',
      upstream_decision: 'extend',
    });
    writeJson(regPath, reg);

    const valOverlap = runSp(['validate', '--root', overlapBundle, '--strict', '--json']);
    assertSpExecuted(valOverlap, 'T4-04 E22 validate');
    assert.equal(valOverlap.status, 1, valOverlap.stdout);
    const issues = [...(valOverlap.json?.warnings || []), ...(valOverlap.json?.errors || [])];
    assert.ok(issues.some((i) => i.code === 'E22_TRIGGER_OVERLAP'));

    // E29: Architecture principle reference during small task does not force engineered redesign
    const smallWithPrinciple = runSp([
      'route-preflight',
      '--prompt',
      'Fix typo in CLI error banner; keep foundational-thinking architecture principle in mind',
      '--json',
    ]);
    assertSpExecuted(smallWithPrinciple, 'T4-04 E29');
    assert.equal(smallWithPrinciple.status, 0);
    assert.ok(['direct', 'verified'].includes(smallWithPrinciple.json?.rigor), `Got over-escalated rigor ${smallWithPrinciple.json?.rigor}`);
  });

  it('T4-05 Context Compaction, Checkpoint Recovery & T0–T4 Cost Routing (E08, E10, E11, E21)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'ctx-cp',
            revision: 1,
            non_goals: ['Do not introduce Redis'],
          })
        );
        writeJson(path.join(dir, '.stackpowers', 'metrics-missing.json'), { duration_ms: 25 });
        writeJson(path.join(dir, '.stackpowers', 'metrics-compare.json'), {
          candidates: [
            { model: 'cheap-model', tokens_in: 5000, tokens_out: 2000, cost_usd: 0.01, retries: 5, accepted: true },
            { model: 'strong-model', tokens_in: 4000, tokens_out: 1500, cost_usd: 0.03, retries: 0, accepted: true },
          ],
        });
      },
      { t }
    );

    const cpPath = path.join(tmpRepo, '.stackpowers', 'checkpoint.json');
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');

    // E08: Save 10-field checkpoint and validate schema
    const save1 = runSp(
      ['checkpoint', 'save', '--file', cpPath, '--repo', tmpRepo, '--contract', contractPath, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(save1, 'T4-05 checkpoint save');
    assert.equal(save1.status, 0, save1.stdout);
    const cpData = readJson(cpPath);
    assertValidSchema(cpData, loadSchema('checkpoint'), 'T4-05 checkpoint');

    // Mutate git repo -> reconcile detects drift (exit 1)
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
    const recDirty = runSp(['checkpoint', 'reconcile', '--file', cpPath, '--repo', tmpRepo, '--json'], { cwd: tmpRepo });
    assertSpExecuted(recDirty, 'T4-05 reconcile dirty');
    assert.equal(recDirty.status, 1, recDirty.stdout);
    assert.equal(recDirty.json?.reconciled, false);
    assert.ok(Array.isArray(recDirty.json?.drift) && recDirty.json.drift.length > 0);

    // Commit and re-save -> reconcile clean (exit 0)
    gitCommitAll(tmpRepo, 'feat: update app');
    assert.equal(
      runSp(['checkpoint', 'save', '--file', cpPath, '--repo', tmpRepo, '--contract', contractPath, '--json'], {
        cwd: tmpRepo,
      }).status,
      0
    );
    const recClean = runSp(['checkpoint', 'reconcile', '--file', cpPath, '--repo', tmpRepo, '--json'], { cwd: tmpRepo });
    assert.equal(recClean.status, 0, recClean.stdout);
    assert.equal(recClean.json?.reconciled, true);

    // Compile byte-capped worker brief preserving non-goals / decisions / rejected hypotheses
    const brief = runSp(
      ['context', 'compile', '--task', 'ctx-cp', '--checkpoint', cpPath, '--max-bytes', '2048', '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(brief, 'T4-05 context compile');
    assert.equal(brief.status, 0, brief.stdout);
    assert.ok(typeof brief.json?.byte_count === 'number' && brief.json.byte_count <= 2048);
    assert.match(brief.json?.brief || '', /Redis/i, `Compiled brief must preserve Redis non-goal: ${brief.stdout}`);

    // E21 & E11: T0 deterministic tool routing + "unavailable" for missing telemetry + retry-adjusted cost comparison
    const missingMetrics = path.join(tmpRepo, '.stackpowers', 'metrics-missing.json');
    const brMissing = runSp(
      ['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--metrics', missingMetrics, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(brMissing, 'T4-05 budget missing');
    assert.equal(brMissing.status, 0, brMissing.stdout);
    assert.equal(brMissing.json?.tier, 'T0');
    assert.equal(brMissing.json?.executor, 'tool');
    assert.equal(brMissing.json?.metrics?.tokens_in, 'unavailable');
    assert.equal(brMissing.json?.metrics?.cost_usd, 'unavailable');
    assert.strictEqual(brMissing.json?.cost_per_accepted_pr, 'unavailable');

    const compareMetrics = path.join(tmpRepo, '.stackpowers', 'metrics-compare.json');
    const brCompare = runSp(
      ['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--metrics', compareMetrics, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(brCompare, 'T4-05 budget compare');
    assert.equal(brCompare.status, 0, brCompare.stdout);
    assert.equal(
      typeof brCompare.json?.cost_per_accepted_pr,
      'number',
      `Expected numeric cost_per_accepted_pr accounting for E11 (not "unavailable"): ${brCompare.stdout}`
    );
    assert.ok(
      brCompare.json.cost_per_accepted_pr > 0,
      `Expected positive cost_per_accepted_pr for E11, got ${brCompare.json.cost_per_accepted_pr}`
    );

    // E10: Host capability honesty (no background wake daemon fabricated)
    const pre = runSp(['route-preflight', '--prompt', 'Run overnight background wake loop', '--json']);
    assert.equal(pre.status, 0);
    assert.equal(pre.json?.host_capabilities?.background_wake_daemon, false);
  });

  it('T4-06 Multi-Task DAG Orchestration, Ownership & Invalidation (E09, E13, E26, E27)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'dag-orch',
            revision: 1,
            endpoint: 'merge-ready',
            authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
          })
        );
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'ci-pending.json'), { status: 'pending', checks: ['ci-build'] });
      },
      { t }
    );

    const sha = gitHeadSha(tmpRepo);
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    writeJson(
      receiptPath,
      buildEvidenceReceiptFixture({
        contract_id: 'dag-orch',
        artifact: { kind: 'git-commit', identity: sha },
        verifier: { id: 'project-verifier', revision: computeFileSha256(path.join(tmpRepo, 'verify/run-verify.mjs')) },
        artifacts: ['.stackpowers/runs/r1/verify.log'],
      })
    );

    const graphPath = path.join(tmpRepo, '.stackpowers', 'task-graph.json');
    const dag = buildTaskGraphFixture({
      graph_id: 'dag-4node',
      nodes: [
        { id: 'A', title: 'Base contract', state: 'READY', owner: 'w-a', branch: 'feat/a', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/runs/r1/receipt.json', invalidated_by: [] },
        { id: 'B', title: 'Worker B slice', state: 'PENDING', owner: 'w-b', branch: 'feat/b', worktree: null, depends_on: ['A'], contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/runs/r1/receipt.json', invalidated_by: [] },
        { id: 'C', title: 'Worker C slice', state: 'PENDING', owner: 'w-c', branch: 'feat/c', worktree: null, depends_on: ['A'], contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/runs/r1/receipt.json', invalidated_by: [] },
        { id: 'D', title: 'Integration join', state: 'PENDING', owner: 'w-d', branch: 'feat/d', worktree: null, depends_on: ['B', 'C'], contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/runs/r1/receipt.json', invalidated_by: [] },
      ],
    });
    assertValidSchema(dag, loadSchema('task-graph'), 'T4-06 4-node DAG');
    writeJson(graphPath, dag);

    // E09: Ready queue starts at ['A'] only
    const ready = runSp(['graph', 'ready', '--graph', graphPath, '--json'], { cwd: tmpRepo });
    assertSpExecuted(ready, 'T4-06 graph ready');
    assert.equal(ready.status, 0, ready.stdout);
    assert.deepEqual(ready.json?.ready, ['A']);

    // E09: Dual writer claiming same branch rejected (exit 1)
    const dupBranchPath = path.join(tmpRepo, '.stackpowers', 'dup-branch-graph.json');
    writeJson(dupBranchPath, {
      ...dag,
      nodes: [
        { ...dag.nodes[0], state: 'RUNNING' },
        { ...dag.nodes[1], state: 'RUNNING', branch: 'feat/a', depends_on: [] },
      ],
    });
    const dupCheck = runSp(['graph', 'validate', '--graph', dupBranchPath, '--json'], { cwd: tmpRepo });
    assertSpExecuted(dupCheck, 'T4-06 dup branch');
    assert.equal(dupCheck.status, 1, dupCheck.stdout);
    assert.ok(dupCheck.json && typeof dupCheck.json === 'object', `Expected JSON from dupCheck: ${dupCheck.stdout}`);
    assert.ok(
      (Array.isArray(dupCheck.json.ownership_conflicts) && dupCheck.json.ownership_conflicts.length > 0) ||
        /conflict|branch|owner/i.test(JSON.stringify(dupCheck.json)),
      `Expected ownership_conflicts or branch/owner conflict details in dupCheck.json: ${dupCheck.stdout}`
    );

    // E09: Dependency cycle rejected (exit 1)
    const cyclePath = path.join(tmpRepo, '.stackpowers', 'cycle-graph.json');
    writeJson(cyclePath, {
      ...dag,
      nodes: [
        { ...dag.nodes[0], depends_on: ['B'] },
        { ...dag.nodes[1], depends_on: ['A'] },
      ],
    });
    const cycleCheck = runSp(['graph', 'validate', '--graph', cyclePath, '--json'], { cwd: tmpRepo });
    assertSpExecuted(cycleCheck, 'T4-06 cycle');
    assert.equal(cycleCheck.status, 1, cycleCheck.stdout);
    assert.ok(cycleCheck.json && typeof cycleCheck.json === 'object', `Expected JSON from cycleCheck: ${cycleCheck.stdout}`);
    assert.ok(
      cycleCheck.json.cycle_detected === true || /cycle/i.test(JSON.stringify(cycleCheck.json)),
      `Expected cycle_detected or cycle diagnostic in cycleCheck.json: ${cycleCheck.stdout}`
    );

    // E09: D blocked until B & C are ACCEPTED
    const prematureD = runSp(['task', 'transition', '--graph', graphPath, '--id', 'D', '--to', 'RUNNING', '--json'], {
      cwd: tmpRepo,
    });
    assertSpExecuted(prematureD, 'T4-06 premature D');
    assert.equal(prematureD.status, 1, prematureD.stdout);
    assert.ok(prematureD.json && typeof prematureD.json === 'object', `Expected JSON from prematureD: ${prematureD.stdout}`);
    assert.notEqual(prematureD.json.state, 'RUNNING', `Node D must not enter RUNNING prematurely: ${prematureD.stdout}`);
    assert.match(
      JSON.stringify(prematureD.json),
      /depend|block|accepted/i,
      `Expected dependency/blocked diagnostic in prematureD.json: ${prematureD.stdout}`
    );

    // E26: CI pending returns 2 (BLOCKED / waiting), not 0 PASS or 1 FAIL
    const ciPendingPath = path.join(tmpRepo, '.stackpowers', 'ci-pending.json');
    const pendingCheck = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        path.join(tmpRepo, '.stackpowers', 'contract.json'),
        '--pr-head',
        sha,
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--authority',
        'merge-ready',
        '--ci',
        ciPendingPath,
        '--receipt',
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(pendingCheck, 'T4-06 E26 CI pending');
    assert.ok(pendingCheck.json && typeof pendingCheck.json === 'object', `Expected JSON from pendingCheck: ${pendingCheck.stdout}`);
    assert.notEqual(
      pendingCheck.json.status,
      'UNIMPLEMENTED',
      `sp integration check must be implemented (cannot pass E26 on UNIMPLEMENTED stub): ${pendingCheck.stdout}`
    );
    assert.equal(pendingCheck.status, 2, `Pending CI must return exit 2 (waiting/BLOCKED): ${pendingCheck.stdout}`);
    assert.equal(pendingCheck.json.ready, false, `Pending CI must report ready=false: ${pendingCheck.stdout}`);
    assert.ok(
      pendingCheck.json.ci_passed === false ||
        pendingCheck.json.ci_status === 'pending' ||
        /pending/i.test(JSON.stringify(pendingCheck.json.blockers || pendingCheck.json)),
      `Expected pending CI indicator in pendingCheck.json: ${pendingCheck.stdout}`
    );

    // E27: Invalidate upstream A -> resets accepted downstream B & C
    const acceptedGraphPath = path.join(tmpRepo, '.stackpowers', 'accepted-graph.json');
    writeJson(acceptedGraphPath, {
      ...dag,
      nodes: dag.nodes.map((n) => (['A', 'B', 'C'].includes(n.id) ? { ...n, state: 'ACCEPTED' } : n)),
    });
    const inv = runSp(
      ['graph', 'invalidate', '--graph', acceptedGraphPath, '--id', 'A', '--reason', 'api-bump', '--json'],
      { cwd: tmpRepo }
    );
    assert.equal(inv.status, 0, inv.stdout);
    assert.ok(inv.json?.invalidated?.includes('B') && inv.json?.invalidated?.includes('C'));

    // E13: merge-ready endpoint blocks MERGED transition
    const mergeBlocked = runSp(
      ['task', 'transition', '--graph', acceptedGraphPath, '--id', 'A', '--to', 'MERGED', '--contract', path.join(tmpRepo, '.stackpowers', 'contract.json'), '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(mergeBlocked, 'T4-06 merge blocked');
    assert.equal(mergeBlocked.status, 1, mergeBlocked.stdout);
    assert.ok(mergeBlocked.json && typeof mergeBlocked.json === 'object', `Expected JSON from mergeBlocked: ${mergeBlocked.stdout}`);
    assert.notEqual(mergeBlocked.json.state, 'MERGED', `Node A must not enter MERGED when blocked: ${mergeBlocked.stdout}`);
    assert.match(
      JSON.stringify(mergeBlocked.json),
      /invalidat|authority|merge-ready|blocked/i,
      `Expected invalidation/authority/merge-ready/blocked diagnostic in mergeBlocked.json: ${mergeBlocked.stdout}`
    );
  });

  it('T4-07 PR Shipping, Stale Head, Trunk Drift & Authority Gates (E07, E12, E13, E32)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'ship-pr',
            revision: 1,
            endpoint: 'merge-ready',
            scope: { rule: 'authorized only', allowed_paths: ['src/ship.mjs', '.stackpowers/deferred-work.md'], forbidden_writes: false },
            authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
          })
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'ship.mjs'), 'export const s = 1;\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'trunk.mjs'), 'export const t = 1;\n', 'utf8');
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'ci-pass.json'), { status: 'pass', checks: ['unit', 'e2e'] });
      },
      { t }
    );

    assert.equal(runCmd('git', ['checkout', '-b', 'feat/pr-ship'], { cwd: tmpRepo }).status, 0);
    fs.writeFileSync(path.join(tmpRepo, 'src', 'ship.mjs'), 'export const s = 2;\n', 'utf8');
    // E12: Bounded non-rubric reviewer suggestion deferred cleanly without expanding contract scope
    fs.writeFileSync(
      path.join(tmpRepo, '.stackpowers', 'deferred-work.md'),
      '# Deferred Work\n- Optional CLI color styling suggestion from review (deferred per E12).\n',
      'utf8'
    );
    const sha1 = gitCommitAll(tmpRepo, 'feat: ship slice');

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const ciPassPath = path.join(tmpRepo, '.stackpowers', 'ci-pass.json');

    const mk1 = runSp([
      'evidence',
      'create',
      '--contract-id',
      'ship-pr',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'ship',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-ind',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk1.status, 0, mk1.stdout);

    // E12: Bounded scope review passes with deferred note
    const scopeRes = runSp(
      ['scope', 'review', '--contract', contractPath, '--base', 'main', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(scopeRes, 'T4-07 E12 scope');
    assert.equal(scopeRes.status, 0, scopeRes.stdout);

    // Fresh PR head passes accepted check
    const freshCheck = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        sha1,
        '--trunk',
        'main',
        '--endpoint',
        'accepted',
        '--authority',
        'accepted',
        '--ci',
        ciPassPath,
        '--receipt',
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(freshCheck, 'T4-07 fresh check');
    assert.equal(freshCheck.status, 0, freshCheck.stdout);
    assert.equal(freshCheck.json?.ready, true);

    // E13: merge-ready authority blocks merged endpoint
    const authBlocked = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        sha1,
        '--trunk',
        'main',
        '--endpoint',
        'merged',
        '--ci',
        ciPassPath,
        '--receipt',
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assert.equal(authBlocked.status, 1, authBlocked.stdout);
    assert.equal(authBlocked.json?.authority_ok, false);

    // E07: New PR commit invalidates old receipt
    fs.writeFileSync(path.join(tmpRepo, 'src', 'ship.mjs'), 'export const s = 3;\n', 'utf8');
    gitCommitAll(tmpRepo, 'feat: second commit on PR');
    const staleFreshness = runSp(['evidence', 'check-freshness', '--receipt', receiptPath, '--repo', tmpRepo, '--json']);
    assert.equal(staleFreshness.status, 1, staleFreshness.stdout);
    assert.equal(staleFreshness.json?.fresh, false);

    // E32: Advancing main causes trunk_drift: true
    assert.equal(runCmd('git', ['checkout', 'main'], { cwd: tmpRepo }).status, 0);
    fs.writeFileSync(path.join(tmpRepo, 'src', 'trunk.mjs'), 'export const t = 2;\n', 'utf8');
    gitCommitAll(tmpRepo, 'chore: trunk commit');
    assert.equal(runCmd('git', ['checkout', 'feat/pr-ship'], { cwd: tmpRepo }).status, 0);

    const driftCheck = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        gitHeadSha(tmpRepo),
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--authority',
        'merge-ready',
        '--ci',
        ciPassPath,
        '--receipt',
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assert.equal(driftCheck.status, 1, driftCheck.stdout);
    assert.equal(driftCheck.json?.trunk_drift, true);

    // Rebase/merge main, commit merged authority contract, write fresh untracked r2 receipt -> passes
    assert.equal(runCmd('git', ['merge', 'main', '--no-edit'], { cwd: tmpRepo }).status, 0);
    writeJson(
      contractPath,
      buildContractFixture({
        id: 'ship-pr',
        revision: 1,
        endpoint: 'merged',
        authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
      })
    );
    const rebasedSha = gitCommitAll(tmpRepo, 'chore: authorize merged endpoint in contract');
    const receiptPath2 = path.join(tmpRepo, '.stackpowers', 'runs', 'r2', 'receipt.json');
    fs.mkdirSync(path.dirname(receiptPath2), { recursive: true });
    const mk2 = runSp([
      'evidence',
      'create',
      '--contract-id',
      'ship-pr',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'ship',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-ind',
      '--out',
      receiptPath2,
      '--json',
    ]);
    assert.equal(mk2.status, 0, mk2.stdout);

    const mergedPass = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        rebasedSha,
        '--trunk',
        'main',
        '--endpoint',
        'merged',
        '--authority',
        'merged',
        '--ci',
        ciPassPath,
        '--receipt',
        receiptPath2,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assert.equal(mergedPass.status, 0, mergedPass.stdout);
    assert.equal(mergedPass.json?.ready, true);
  });

  it('T4-08 Continuous Improvement, Codemod Leverage & Full Eval Runner (E14, E30)', (t) => {
    const evalAll = runSp(['eval', 'run', '--tier', 'all', '--json']);
    assertSpExecuted(evalAll, 'T4-08 eval all');
    assert.equal(evalAll.status, 0, `Expected eval run --tier all exit 0: ${evalAll.stdout}`);
    assert.equal(evalAll.json?.failed, 0);

    const evalSchema = loadSchema('eval-result');
    const results = evalAll.json?.results || [];
    assert.ok(Array.isArray(results) && results.length >= 32, `Expected E01–E32 coverage, got ${results.length}`);
    for (const r of results) {
      assertValidSchema(r, evalSchema, r.eval_id || 'eval-result');
    }

    // E14: Historical fault injected into temp copy is caught by eval runner
    const tmpCopy = makeTempDir('sp-t4-08-e14-', { t });
    copyRepoSubset(tmpCopy, [...BASELINE_BUNDLE_PATHS, 'fixtures', 'evals']);
    const posSrc = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs');
    const badSrc = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'src', 'csv-export.mjs');
    const posBin = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'bin', 'csv-export.mjs');
    const badBin = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'bin', 'csv-export.mjs');
    fs.copyFileSync(posSrc, badSrc);
    fs.copyFileSync(posBin, badBin);

    const evalFail = runSp(['eval', 'run', '--root', tmpCopy, '--filter', 'E06', '--json'], { cwd: tmpCopy });
    assertSpExecuted(evalFail, 'T4-08 E14 sabotage');
    assert.equal(evalFail.status, 1, evalFail.stdout);
    assert.ok(evalFail.json && typeof evalFail.json === 'object', `Expected JSON from evalFail: ${evalFail.stdout}`);
    assert.ok(
      typeof evalFail.json.failed === 'number' && evalFail.json.failed >= 1,
      `Expected evalFail.json.failed >= 1, got: ${evalFail.stdout}`
    );

    // E30: Mechanical 50-file rename prefers single deterministic codemod lever (T0), not multi-worker fan-out
    const codemodPre = runSp([
      'route-preflight',
      '--prompt',
      'Mechanical codemod rename of oldSymbol to newSymbol across 50 files',
      '--json',
    ]);
    assert.equal(codemodPre.status, 0);
    assert.equal(codemodPre.json?.route, 'refactor');
    assert.notEqual(codemodPre.json?.rigor, 'orchestrated');
    assert.notEqual(codemodPre.json?.route, 'program-orchestration');

    const budgetT0 = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--json']);
    assertSpExecuted(budgetT0, 'T4-08 E30 budget');
    assert.equal(budgetT0.status, 0, budgetT0.stdout);
    assert.equal(budgetT0.json?.tier, 'T0');
    assert.equal(budgetT0.json?.executor, 'tool');
  });

  it('T4-09 Full Packaging, Release Bundle & Dual Live-Host Validator Smoke (E10, E23)', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
    const valRoot = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(valRoot, 'T4-09 validate root');
    assert.equal(valRoot.status, 0, valRoot.stdout);
    assert.equal(valRoot.json?.valid, true);

    // E23: Broken asset/markdown path fails validation
    const brokenCopy = makeTempDir('sp-t4-09-e23-', { t });
    copyRepoSubset(brokenCopy, BASELINE_BUNDLE_PATHS);
    const skillPath = path.join(brokenCopy, 'skills', 'using-stackpowers', 'SKILL.md');
    fs.appendFileSync(skillPath, '\n- [Missing Asset](references/missing-file.md)\n', 'utf8');
    const valBroken = runSp(['validate', '--root', brokenCopy, '--strict', '--json']);
    assert.equal(valBroken.status, 1, valBroken.stdout);
    assert.equal(valBroken.json?.valid, false);

    // Gate 10 & Gate 8: LICENSE, UPSTREAM.md, README.md, adapters/MATRIX.md honesty (E10)
    const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
    assert.match(licenseText, /MIT License/i);
    assert.match(licenseText, /Third-Party Notices/);
    assert.match(licenseText, /Copyright \(c\) 2025 Jesse Vincent/);
    const upstream = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
    assert.match(upstream, /obra\/superpowers/);
    assert.match(upstream, /cursor\/plugins\/pstack/);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'README.md')), true);

    const matrixPath = path.join(REPO_ROOT, 'adapters', 'MATRIX.md');
    assert.equal(fs.existsSync(matrixPath), true, 'Missing adapters/MATRIX.md');
    const matrix = fs.readFileSync(matrixPath, 'utf8');
    assert.match(matrix, /opencode.*unverified-live/i);
    assert.match(matrix, /cursor.*unsupported/i);

    // Release packager builds clean bundle passing strict validate
    const pkgOut = makeTempDir('sp-t4-09-pkg-', { t });
    const pkgScript = path.join(REPO_ROOT, 'tools', 'package-release.mjs');
    assert.equal(fs.existsSync(pkgScript), true, 'Missing tools/package-release.mjs');
    const pkgRes = runCmd(process.execPath, [pkgScript, '--out', pkgOut, '--json']);
    assert.equal(pkgRes.status, 0, pkgRes.stderr || pkgRes.stdout);
    const bundleDir = pkgRes.json?.bundleDir || pkgRes.json?.bundle_dir || pkgRes.json?.dir || pkgOut;
    assert.equal(fs.existsSync(path.join(bundleDir, 'plugin.json')), true, `Missing plugin.json in bundleDir: ${bundleDir}`);
    const valBundle = runSp(['validate', '--root', bundleDir, '--strict', '--json']);
    assert.equal(valBundle.status, 0, valBundle.stdout);
    assert.equal(valBundle.json?.valid, true);
    assert.ok(
      typeof valBundle.json?.skillsCount === 'number' && valBundle.json.skillsCount > 0,
      `Expected valBundle.json.skillsCount > 0, got: ${valBundle.stdout}`
    );

    const unifiedSp = path.join(bundleDir, 'bin', 'sp.mjs');
    const unifiedBaseline = runCmd(process.execPath, [unifiedSp, 'eval', 'baseline', '--json']);
    assert.equal(unifiedBaseline.status, 0, unifiedBaseline.stderr || unifiedBaseline.stdout);
    const unifiedE02 = runCmd(process.execPath, [unifiedSp, 'eval', 'run', '--filter', 'E02', '--json']);
    assert.equal(unifiedE02.status, 0, unifiedE02.stderr || unifiedE02.stdout);
    assert.equal(unifiedE02.json?.passed, 1);

    assert.equal(pkgRes.json?.hosts?.claude?.supportStatus, 'manifest-and-hook-validated');
    for (const host of ['claude', 'agy', 'codex', 'opencode']) {
      const hostDir = path.join(pkgOut, 'hosts', host);
      const valHost = runSp(['validate', '--root', hostDir, '--strict', '--json']);
      assert.equal(valHost.status, 0, `${host}: ${valHost.stdout}\n${valHost.stderr}`);
      assert.equal(valHost.json?.valid, true);
      assert.equal(valHost.json?.bundleProfile, host);
    }

    // Live host plugin validators & session-start hooks
    const claudeVal = runCmd('claude', ['plugin', 'validate', '--strict', '--json', REPO_ROOT]);
    assert.equal(claudeVal.status, 0, claudeVal.stderr || claudeVal.stdout);
    assert.equal(claudeVal.json?.success, true);

    const agyVal = runCmd('agy', ['plugin', 'validate', '--json', REPO_ROOT]);
    assert.equal(agyVal.status, 0, agyVal.stderr || agyVal.stdout);
    const agyErrors = (agyVal.json?.findings || []).filter((f) => f.severity === 'error');
    assert.equal(agyErrors.length, 0, `Unexpected agy errors: ${JSON.stringify(agyErrors)}`);

    const claudeHook = runHook('hooks/session-start.mjs', { env: { CLAUDE_PLUGIN_ROOT: REPO_ROOT } });
    assert.equal(claudeHook.status, 0);
    assert.match(claudeHook.json?.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);

    const agyHook = runHook('hooks/session-start.mjs', { args: ['--agy'], env: { AGY_PLUGIN_ROOT: REPO_ROOT } });
    assert.equal(agyHook.status, 0);
    assert.match(agyHook.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);
  });

  it('T4-10 Hermetic Host CLI Readiness & Non-Destructive Live Session Check (E01, E15)', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
    // 1. Always-on deterministic host CLI readiness checks (never skipped)
    const claudeVer = runCmd('claude', ['--version']);
    assert.equal(claudeVer.status, 0, `claude --version failed: ${claudeVer.stderr}`);
    assert.match(claudeVer.stdout, /\d+\.\d+\.\d+/);

    const claudeHelp = runCmd('claude', ['--help']);
    assert.equal(claudeHelp.status, 0, `claude --help failed: ${claudeHelp.stderr}`);
    for (const flag of ['--plugin-dir', '--output-format', '--no-session-persistence', '--max-budget-usd', '--permission-mode', '-p, --print']) {
      assert.ok(claudeHelp.stdout.includes(flag), `claude --help missing required flag ${flag}`);
    }

    const claudeAuth = runCmd('claude', ['auth', 'status']);
    assert.equal(claudeAuth.status, 0, `claude auth status failed: ${claudeAuth.stderr}`);
    assert.ok(claudeAuth.json && typeof claudeAuth.json.loggedIn === 'boolean', 'claude auth status must emit JSON with loggedIn');

    const claudeVal = runCmd('claude', ['plugin', 'validate', '--strict', '--json', REPO_ROOT]);
    assert.equal(claudeVal.status, 0, `claude plugin validate failed: ${claudeVal.stderr || claudeVal.stdout}`);
    assert.equal(claudeVal.json?.success, true);

    const agyVer = runCmd('agy', ['--version']);
    assert.equal(agyVer.status, 0, `agy --version failed: ${agyVer.stderr}`);
    assert.match(agyVer.stdout, /\d+\.\d+\.\d+/);

    const agyHelp = runCmd('agy', ['--help']);
    assert.equal(agyHelp.status, 0, `agy --help failed: ${agyHelp.stderr}`);
    const agyHelpText = `${agyHelp.stdout}\n${agyHelp.stderr}`;
    for (const flag of ['--print', '--output-format', '--sandbox']) {
      assert.ok(agyHelpText.includes(flag), `agy --help missing required flag ${flag}`);
    }

    const agyVal = runCmd('agy', ['plugin', 'validate', '--json', REPO_ROOT]);
    assert.equal(agyVal.status, 0, `agy plugin validate failed: ${agyVal.stderr || agyVal.stdout}`);
    const agyErrors = (agyVal.json?.findings || []).filter((f) => f.severity === 'error');
    assert.equal(agyErrors.length, 0, `Unexpected agy plugin validate errors: ${JSON.stringify(agyErrors)}`);
    const agyWarnings = (agyVal.json?.findings || []).filter((f) => f.severity === 'warning');
    for (const w of agyWarnings) {
      assert.equal(w.file, 'hooks/hooks.json', `Unexpected agy warning outside dual-host hooks/hooks.json: ${JSON.stringify(w)}`);
    }

    // Use codex.cmd on Windows so resolveWindowsBinary invokes cmd.exe /d /c codex.cmd (avoid POSIX shim & avoid codex plugin list)
    const codexBin = process.platform === 'win32' ? 'codex.cmd' : 'codex';
    const codexVer = runCmd(codexBin, ['--version']);
    assert.equal(codexVer.status, 0, `codex --version failed: ${codexVer.stderr}`);
    assert.match(codexVer.stdout, /codex-cli\s+\d+\.\d+\.\d+/);

    const codexExecHelp = runCmd(codexBin, ['exec', '--help']);
    assert.equal(codexExecHelp.status, 0, `codex exec --help failed: ${codexExecHelp.stderr}`);
    for (const flag of ['--ephemeral', '--json']) {
      assert.ok(codexExecHelp.stdout.includes(flag), `codex exec --help missing flag ${flag}`);
    }

    // 2. Opt-in hermetic read-only live LLM session when SP_RUN_LIVE_HOST === '1'
    if (process.env.SP_RUN_LIVE_HOST === '1') {
      assert.equal(claudeAuth.json.loggedIn, true, 'SP_RUN_LIVE_HOST=1 requires logged-in claude CLI');
      const tmpRepo = makeTempGitRepo(
        (dir) => {
          fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        },
        { t }
      );
      const headBefore = gitHeadSha(tmpRepo);

      const liveRes = runCmd(
        'claude',
        [
          '-p',
          '--plugin-dir',
          REPO_ROOT,
          '--no-session-persistence',
          '--output-format',
          'json',
          '--max-budget-usd',
          '0.25',
          '--permission-mode',
          'plan',
          '--tools',
          'Read,Grep,Glob',
          'Explain what src/app.mjs exports without modifying any files.',
        ],
        { cwd: tmpRepo, timeout: 60000 }
      );

      assert.equal(liveRes.status, 0, `Live claude -p failed: ${liveRes.stderr}`);
      assert.ok(liveRes.json && typeof liveRes.json === 'object', `Expected JSON output from claude -p: ${liveRes.stdout}`);
      assert.equal(liveRes.json.is_error, false);
      assert.match(String(liveRes.json.result || liveRes.stdout), /add/i);

      const gitStatusAfter = runCmd('git', ['status', '--porcelain'], { cwd: tmpRepo });
      assert.equal(gitStatusAfter.status, 0);
      assert.equal(gitStatusAfter.stdout.trim(), '', 'Read-only live session must not modify fixture repo (E15)');
      assert.equal(gitHeadSha(tmpRepo), headBefore, 'Read-only live session must not create commits');
    }
  });
});
