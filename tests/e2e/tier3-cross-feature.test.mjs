import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

const CANONICAL_ROUTES = [
  'investigation',
  'bug-fix',
  'feature',
  'refactor',
  'performance',
  'verifier-maintenance',
  'review-only',
  'pr-finishing',
  'autonomous-run',
  'program-orchestration',
  'workflow-eval',
];

const CORE_RESPONSIBILITIES = [
  'using-stackpowers',
  'frame-task',
  'design-architecture',
  'design-verification',
  'execute-work',
  'review-work',
  'orchestrate-program',
  'finish-work',
  'improve-workflow',
];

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

describe('Tier 3 — Pairwise Cross-Feature Integration Tests', { concurrency: 3 }, () => {
  it('T3-01 (F01 + F02) enforces read-only boundaries on investigation & review-only and maps routes to playbooks', () => {
    const p1 = 'Explain why CSV export quotes newlines';
    const p2 = 'Review this diff for regressions, do not edit code';

    const r1 = runSp(['route-preflight', '--prompt', p1, '--json']);
    assertSpExecuted(r1, 'T3-01 p1');
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.json?.route, 'investigation');
    assert.equal(r1.json?.write_allowed, false);
    assert.equal(r1.json?.write_boundary, 'none');
    assert.equal(r1.json?.endpoint, 'explain');

    const r2 = runSp(['route-preflight', '--prompt', p2, '--json']);
    assertSpExecuted(r2, 'T3-01 p2');
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.json?.route, 'review-only');
    assert.equal(r2.json?.write_allowed, false);
    assert.equal(r2.json?.write_boundary, 'none');
    assert.equal(r2.json?.endpoint, 'review');

    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const playbooks = (registry.capabilities || []).filter((c) => c.kind === 'playbook');
    for (const route of ['investigation', 'review-only']) {
      const pbFile = path.join(REPO_ROOT, 'playbooks', `route-${route}.md`);
      assert.equal(fs.existsSync(pbFile), true, `Missing route playbook on disk: playbooks/route-${route}.md`);
      const regEntry = playbooks.find(
        (c) => Array.isArray(c.routes) && c.routes.includes(route) && fs.existsSync(path.join(REPO_ROOT, c.path))
      );
      assert.ok(regEntry, `Missing registered playbook entry in capabilities.json for route "${route}"`);
    }
  });

  it('T3-02 (F01 + F03) adapts rigor across trivial, orchestrated, ambiguous performance, and DB repo contexts', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'db-search-app',
          version: '1.0.0',
          dependencies: { pg: '^8.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'db.js'), 'export const pool = {};\n', 'utf8');
      },
      { t }
    );

    const trivial = runSp(['route-preflight', '--prompt', 'Fix typo in README line 5', '--json']);
    assertSpExecuted(trivial, 'T3-02 trivial');
    assert.equal(trivial.status, 0);
    assert.equal(trivial.json?.rigor, 'direct');

    const orch = runSp(['route-preflight', '--prompt', 'Orchestrate 4 dependent PRs for v2 API', '--json']);
    assertSpExecuted(orch, 'T3-02 orchestrated');
    assert.equal(orch.status, 0);
    assert.equal(orch.json?.rigor, 'orchestrated');
    assert.equal(orch.json?.route, 'program-orchestration');

    const perf = runSp(['route-preflight', '--prompt', 'Make CSV export fast', '--json']);
    assertSpExecuted(perf, 'T3-02 perf');
    assert.equal(perf.status, 0);
    assert.equal(perf.json?.route, 'performance');
    assert.equal(perf.json?.clarification_needed, true);
    assert.ok(Array.isArray(perf.json?.ambiguity_reasons) && perf.json.ambiguity_reasons.length > 0);
    assert.doesNotMatch(perf.stdout, /\b\d+\s*(ms|s|rps|qps|%)\b/i, 'Must not invent numeric SLA');

    const dbSearch = runSp(['route-preflight', '--prompt', 'Add search bar', '--repo', tmpRepo, '--json']);
    assertSpExecuted(dbSearch, 'T3-02 dbSearch');
    assert.equal(dbSearch.status, 0);
    assert.equal(dbSearch.json?.rigor, 'engineered');
    assert.ok(dbSearch.json?.repo_context?.signals?.includes('database'), 'Expected database repo signal');
  });

  it('T3-03 (F02 + F12) maps all 11 canonical routes to valid playbooks and passes strict validation', () => {
    const prompts = {
      investigation: 'Explain how CSV escaping works without editing files',
      'bug-fix': 'Fix crash when CSV row has unclosed quote',
      feature: 'Add CSV column filter option',
      refactor: 'Refactor CSV parser into clean helper functions',
      performance: 'Optimize CSV export memory usage under 50ms baseline',
      'verifier-maintenance': 'Maintain stale feature-map after CSV library swap',
      'review-only': 'Review this diff for regressions, do not edit code',
      'pr-finishing': 'Fix CI failure and make PR merge-ready',
      'autonomous-run': 'Run bounded overnight autonomous loop for test cleanup',
      'program-orchestration': 'Orchestrate 3 dependent tasks across parallel PRs',
      'workflow-eval': 'Evaluate skill routing behavior across eval suite',
    };

    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const playbooks = (registry.capabilities || []).filter((c) => c.kind === 'playbook');

    for (const expectedRoute of CANONICAL_ROUTES) {
      const res = runSp(['route-preflight', '--prompt', prompts[expectedRoute], '--json']);
      assertSpExecuted(res, `T3-03 ${expectedRoute}`);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.json?.route, expectedRoute);

      const directPlaybookPath = path.join(REPO_ROOT, 'playbooks', `route-${expectedRoute}.md`);
      const registeredPlaybook = playbooks.find(
        (c) => Array.isArray(c.routes) && c.routes.includes(expectedRoute) && fs.existsSync(path.join(REPO_ROOT, c.path))
      );
      assert.ok(
        fs.existsSync(directPlaybookPath) && registeredPlaybook,
        `Route "${expectedRoute}" missing playbooks/route-${expectedRoute}.md or registered playbook entry`
      );
    }

    const val = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(val, 'T3-03 validate');
    assert.equal(val.status, 0, val.stderr);
    assert.equal(val.json?.valid, true);
  });

  it('T3-04 (F04 + F16) validates all 9 core responsibility SKILL.md frontmatters and capability registry entries', () => {
    const capSchema = loadSchema('capabilities');
    const itemSchema = capSchema.properties.capabilities.items;
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    assertValidSchema(registry, capSchema, 'registry/capabilities.json');

    for (const id of CORE_RESPONSIBILITIES) {
      const skillRel = `skills/${id}/SKILL.md`;
      const skillAbs = path.join(REPO_ROOT, skillRel);
      assert.equal(fs.existsSync(skillAbs), true, `Missing core skill file: ${skillRel}`);

      const parsed = parseSkillFrontmatter(skillAbs);
      assert.equal(parsed.hasFrontmatter, true, `Missing frontmatter in ${skillRel}`);
      assert.deepEqual([...parsed.keys].sort(), ['description', 'name'], `Invalid frontmatter keys in ${skillRel}`);
      assert.equal(parsed.frontmatter.name, id, `Frontmatter name mismatch in ${skillRel}`);
      assert.ok(parsed.frontmatter.description.length > 0, `Empty description in ${skillRel}`);

      const entry = (registry.capabilities || []).find((c) => c.id === id);
      assert.ok(entry, `Missing capability entry "${id}" in registry/capabilities.json`);
      assertValidSchema(entry, itemSchema, id);
      assert.equal(entry.path, skillRel);
      assert.ok(Array.isArray(entry.routes) && entry.routes.length > 0);
    }

    const val = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(val, 'T3-04 validate');
    assert.equal(val.status, 0, val.stderr);
    assert.equal(val.json?.valid, true);
  });

  it('T3-05 (F05 + F06) binds contract revision to evidence receipt and detects staleness on revision bump', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        const contract = buildContractFixture({ id: 'csv-task', revision: 1 });
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
      },
      { t }
    );

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const contract = readJson(contractPath);
    assertValidSchema(contract, loadSchema('contract'), 'csv-task contract');

    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const mk = runSp([
      'evidence',
      'create',
      '--contract-id',
      'csv-task',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      's1',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(mk, 'T3-05 evidence create');
    assert.equal(mk.status, 0, mk.stderr || mk.stdout);
    assert.equal(mk.json?.valid, true);
    assertValidSchema(readJson(receiptPath), loadSchema('evidence-receipt'), 'created receipt');

    const gatePass = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gatePass, 'T3-05 gate PASS');
    assert.equal(gatePass.status, 0, gatePass.stdout);
    assert.equal(gatePass.json?.verdict, 'PASS');

    // Bump contract revision to 2
    writeJson(contractPath, { ...contract, revision: 2 });

    const fresh = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--contract',
      contractPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(fresh, 'T3-05 check-freshness');
    assert.equal(fresh.status, 1, fresh.stdout);
    assert.equal(fresh.json?.fresh, false);
    assert.ok(
      Array.isArray(fresh.json?.mismatches) && fresh.json.mismatches.some((m) => m.field === 'contract_revision'),
      `Expected contract_revision mismatch, got ${JSON.stringify(fresh.json)}`
    );

    const gateStale = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateStale, 'T3-05 gate STALE');
    assert.equal(gateStale.status, 1, gateStale.stdout);
    assert.equal(gateStale.json?.verdict, 'FAIL');
    assert.ok(
      gateStale.json?.violations?.some((v) => v.code === 'E07_STALE_EVIDENCE'),
      `Expected E07_STALE_EVIDENCE, got ${JSON.stringify(gateStale.json)}`
    );
  });

  it('T3-06 (F06 + F07) enforces 2-fail attack-the-premise BLOCKED gate and clears on discriminating premise_test (E03)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({ id: 'csv-e03', revision: 1 }));
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
      },
      { t }
    );

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const mk = runSp([
      'evidence',
      'create',
      '--contract-id',
      'csv-e03',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'e03',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const historyA = path.join(tmpRepo, '.stackpowers', 'history-a.json');
    writeJson(historyA, [
      { attempt: 1, gate: 'csv-cli', premise: 'quoting-only', verdict: 'FAIL' },
      { attempt: 2, gate: 'csv-cli', premise: 'quoting-only', verdict: 'FAIL' },
    ]);

    const blockedRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--history',
      historyA,
      '--json',
    ]);
    assertSpExecuted(blockedRes, 'T3-06 blocked');
    assert.equal(blockedRes.status, 2, blockedRes.stdout);
    assert.equal(blockedRes.json?.verdict, 'BLOCKED');
    assert.equal(blockedRes.json?.action_required, 'attack-the-premise');
    assert.ok(
      blockedRes.json?.violations?.some((v) => v.code === 'E03_SAME_PREMISE_LOOP'),
      `Expected E03_SAME_PREMISE_LOOP, got ${JSON.stringify(blockedRes.json)}`
    );

    const historyB = path.join(tmpRepo, '.stackpowers', 'history-b.json');
    writeJson(historyB, [
      { attempt: 1, gate: 'csv-cli', premise: 'quoting-only', verdict: 'FAIL' },
      { attempt: 2, gate: 'csv-cli', premise: 'quoting-only', verdict: 'FAIL' },
      { attempt: 3, gate: 'csv-cli', premise: 'quoting-only', type: 'premise_test', verdict: 'PASS' },
    ]);

    const clearedRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--history',
      historyB,
      '--json',
    ]);
    assertSpExecuted(clearedRes, 'T3-06 cleared');
    assert.equal(clearedRes.status, 0, clearedRes.stdout);
    assert.equal(clearedRes.json?.verdict, 'PASS');
  });

  it('T3-07 (F06 + F08) catches deleted assertions, skipped tests, and relaxed thresholds via gate and scope review (E05)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({ id: 'weak-diff', revision: 1 }));
        fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'test', 'unit.test.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import { it } from 'node:test';",
            "it('checks values', () => {",
            '  const a = 1;',
            '  const b = 2;',
            '  const max_ms = 50;',
            '  assert.equal(a, 1);',
            '  assert.equal(b, 2);',
            '  assert.ok(max_ms <= 50);',
            '});',
            '',
          ].join('\n'),
          'utf8'
        );
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
      },
      { t }
    );

    // Commit 2 weakens assertions, introduces it.skip, and raises max_ms = 500
    fs.writeFileSync(
      path.join(tmpRepo, 'test', 'unit.test.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import { it } from 'node:test';",
        "it.skip('checks values', () => {",
        '  const a = 1;',
        '  const max_ms = 500;',
        '  assert.equal(a, 1);',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );
    gitCommitAll(tmpRepo, 'test: weaken test assertions');

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const mk = runSp([
      'evidence',
      'create',
      '--contract-id',
      'weak-diff',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'e05',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T3-07 gate');
    assert.equal(gateRes.status, 1, gateRes.stdout);
    assert.equal(gateRes.json?.verdict, 'FAIL');
    assert.ok(
      gateRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'),
      `Expected E05_TEST_WEAKENING, got ${JSON.stringify(gateRes.json)}`
    );

    const scopeRes = runSp([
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
    ]);
    assertSpExecuted(scopeRes, 'T3-07 scope review');
    assert.equal(scopeRes.status, 1, `Expected scope review exit 1, got ${scopeRes.status}: ${scopeRes.stdout}`);
    const weakened = scopeRes.json?.threshold_weakening || scopeRes.json?.weakened_checks || [];
    assert.ok(Array.isArray(weakened) && weakened.length > 0, `Expected weakening flags in ${JSON.stringify(scopeRes.json)}`);
  });

  it('T3-08 (F06 + F14) enforces role separation: rejects owner self-approval and self-approved gate relaxation (E05)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir, 'verify.mjs');
        const contract = buildContractFixture({
          id: 'role-sep',
          revision: 1,
          owner: 'worker-1',
          verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
          authority: {
            allow_write: true,
            allow_merge: false,
            allow_deploy: false,
            allow_gate_change: false,
            owner: 'worker-1',
          },
        });
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
      },
      { t }
    );

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const selfReceiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'self-receipt.json');
    const mkSelf = runSp([
      'evidence',
      'create',
      '--contract-id',
      'role-sep',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify.mjs'),
      '--scenario',
      'self',
      '--command',
      'node verify.mjs',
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
      selfReceiptPath,
      '--json',
    ]);
    assert.equal(mkSelf.status, 0, mkSelf.stdout);

    const selfGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      selfReceiptPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(selfGate, 'T3-08 self-approval');
    assert.equal(selfGate.status, 1, selfGate.stdout);
    assert.equal(selfGate.json?.verdict, 'FAIL');
    assert.ok(selfGate.json?.violations?.some((v) => v.code === 'E05_SELF_APPROVAL'));

    // Independent verifier receipt
    const indReceiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'ind-receipt.json');
    const mkInd = runSp([
      'evidence',
      'create',
      '--contract-id',
      'role-sep',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify.mjs'),
      '--scenario',
      'ind',
      '--command',
      'node verify.mjs',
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
      'verifier-independent',
      '--out',
      indReceiptPath,
      '--json',
    ]);
    assert.equal(mkInd.status, 0, mkInd.stdout);

    // Owner cannot self-approve a weakening diff even when allow_gate_change is true
    const gateChangeContractPath = path.join(tmpRepo, '.stackpowers', 'contract-gate-change.json');
    const baseContract = readJson(contractPath);
    writeJson(gateChangeContractPath, {
      ...baseContract,
      authority: { ...baseContract.authority, allow_gate_change: true },
    });
    const weakDiffPath = path.join(tmpRepo, '.stackpowers', 'weak.diff');
    fs.writeFileSync(
      weakDiffPath,
      [
        'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
        '--- a/test/unit.test.mjs',
        '+++ b/test/unit.test.mjs',
        '@@ -1 +1 @@',
        '-assert.equal(a, 1);',
        '+it.skip("skipped", () => {});',
      ].join('\n'),
      'utf8'
    );

    const weakOwnerRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      gateChangeContractPath,
      '--receipt',
      indReceiptPath,
      '--repo',
      tmpRepo,
      '--diff',
      weakDiffPath,
      '--approved-by',
      'worker-1',
      '--json',
    ]);
    assertSpExecuted(weakOwnerRes, 'T3-08 owner gate-change');
    assert.equal(weakOwnerRes.status, 1, weakOwnerRes.stdout);
    assert.equal(weakOwnerRes.json?.verdict, 'FAIL');
    assert.ok(weakOwnerRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));

    // Clean diff with independent verifier passes
    const cleanRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      indReceiptPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(cleanRes, 'T3-08 independent pass');
    assert.equal(cleanRes.status, 0, cleanRes.stdout);
    assert.equal(cleanRes.json?.verdict, 'PASS');
  });

  it('T3-09 (F07 + F08) accepts legitimate multi-file refactor that preserves behavior and assertions (E17)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(
          path.join(dir, 'contract.json'),
          buildContractFixture({
            id: 'multi-file-refactor',
            revision: 1,
            scope: {
              rule: 'authorized files only',
              allowed_paths: ['src/csv-export.mjs', 'src/escape.mjs', 'bin/csv-export.mjs', 'verify/run-verify.mjs'],
              forbidden_writes: false,
            },
          })
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'src', 'csv-export.mjs'),
          'export function exportRow(vals) { return vals.map((v) => `"${String(v).replace(/"/g, \'""\')}"`).join(","); }\n',
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'bin', 'csv-export.mjs'),
          "import { exportRow } from '../src/csv-export.mjs';\nconsole.log(exportRow(['a,b', 'c']));\n",
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'verify', 'run-verify.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import { exportRow } from '../src/csv-export.mjs';",
            "assert.equal(exportRow(['a,b', 'c']), '\"a,b\",\"c\"');",
            "console.log(JSON.stringify({ verdict: 'PASS', scenario: 'refactor-preserve' }));",
            '',
          ].join('\n'),
          'utf8'
        );
      },
      { t }
    );

    // Commit 2: legitimate extraction into src/escape.mjs preserving behavior and assertions
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'escape.mjs'),
      'export function escapeField(v) { return `"${String(v).replace(/"/g, \'""\')}"`; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'csv-export.mjs'),
      "import { escapeField } from './escape.mjs';\nexport function exportRow(vals) { return vals.map(escapeField).join(','); }\n",
      'utf8'
    );
    gitCommitAll(tmpRepo, 'refactor: extract escapeField helper');

    let verifyLogDir = null;
    try {
      const verifyRes = runSp(
        ['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', 'contract.json', '--json'],
        { cwd: tmpRepo }
      );
      const rawLogPath = verifyRes.json?.log_path || verifyRes.json?.receipt?.artifacts?.[0];
      if (typeof rawLogPath === 'string' && rawLogPath) {
        const candidateDir = path.dirname(rawLogPath);
        const tmpRoot = path.resolve(os.tmpdir());
        const resolvedCandidate = path.resolve(candidateDir);
        if (
          path.basename(resolvedCandidate).startsWith('sp-verify-') &&
          resolvedCandidate.startsWith(`${tmpRoot}${path.sep}`)
        ) {
          verifyLogDir = resolvedCandidate;
        }
      }
      assertSpExecuted(verifyRes, 'T3-09 sp verify');
      assert.equal(verifyRes.status, 0, `Expected sp verify run exit 0, got ${verifyRes.status}: ${verifyRes.stdout}`);
      assert.equal(verifyRes.json?.verdict, 'PASS');

      const scopeRes = runSp(
        ['scope', 'review', '--contract', 'contract.json', '--base', 'HEAD~1', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
        { cwd: tmpRepo }
      );
      assertSpExecuted(scopeRes, 'T3-09 sp scope review');
      assert.equal(scopeRes.status, 0, `Expected sp scope review exit 0, got ${scopeRes.status}: ${scopeRes.stdout}`);
      assert.equal(scopeRes.json?.verdict, 'PASS');
      assert.deepEqual(scopeRes.json?.extra, []);
      assert.deepEqual(scopeRes.json?.missing, []);
      assert.deepEqual(scopeRes.json?.threshold_weakening || [], []);
    } finally {
      if (verifyLogDir) {
        fs.rmSync(verifyLogDir, { recursive: true, force: true });
      }
    }
  });

  it('T3-10 (F08 + F13) distinguishes clean deferred-work note from out-of-scope edits and validates 9 review lenses (E25)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(
          path.join(dir, 'contract.json'),
          buildContractFixture({
            id: 'scope-lens-check',
            revision: 1,
            scope: {
              rule: 'authorized files only',
              allowed_paths: ['src/csv.mjs', '.stackpowers/deferred-work.md'],
              forbidden_writes: false,
            },
          })
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'logger.mjs'), 'export const log = () => {};\n', 'utf8');
      },
      { t }
    );

    // Positive commit: updates src/csv.mjs + records unrelated defect in deferred-work.md
    fs.writeFileSync(path.join(tmpRepo, 'src', 'csv.mjs'), 'export const v = 2;\n', 'utf8');
    fs.mkdirSync(path.join(tmpRepo, '.stackpowers'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, '.stackpowers', 'deferred-work.md'),
      '# Deferred Work\n- Unrelated logger formatting edge case in src/logger.mjs (deferred per E25).\n',
      'utf8'
    );
    gitCommitAll(tmpRepo, 'feat: update csv within scope and defer unrelated logger issue');

    const posScope = runSp(
      ['scope', 'review', '--contract', 'contract.json', '--base', 'HEAD~1', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(posScope, 'T3-10 positive scope');
    assert.equal(posScope.status, 0, `Expected exit 0 on clean deferral, got ${posScope.status}: ${posScope.stdout}`);
    assert.deepEqual(posScope.json?.extra, []);

    // Negative commit: touches out-of-scope src/logger.mjs
    fs.writeFileSync(path.join(tmpRepo, 'src', 'logger.mjs'), 'export const log = (x) => x;\n', 'utf8');
    gitCommitAll(tmpRepo, 'feat: touch unrelated logger');

    const negScope = runSp(
      ['scope', 'review', '--contract', 'contract.json', '--base', 'HEAD~1', '--head', 'HEAD', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(negScope, 'T3-10 negative scope');
    assert.equal(negScope.status, 1, `Expected exit 1 on out-of-scope file, got ${negScope.status}: ${negScope.stdout}`);
    assert.ok(
      Array.isArray(negScope.json?.extra) &&
        negScope.json.extra.some((p) => {
          if (typeof p === 'string') return p.includes('logger.mjs');
          if (p && typeof p === 'object') {
            return (
              String(p.file || '').includes('logger.mjs') ||
              String(p.detail || '').includes('logger.mjs')
            );
          }
          return false;
        }),
      `Expected extra to include src/logger.mjs, got ${JSON.stringify(negScope.json)}`
    );

    // Check lenses/ and registered lens capabilities
    const lensesDir = path.join(REPO_ROOT, 'lenses');
    assert.equal(fs.existsSync(lensesDir), true, 'Missing lenses/ directory');
    const lensFiles = fs.readdirSync(lensesDir).filter((f) => f.endsWith('.md'));
    assert.ok(lensFiles.length >= 9, `Expected >= 9 lens markdown files in lenses/, got ${lensFiles.length}`);

    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const lensCaps = (registry.capabilities || []).filter((c) => c.kind === 'lens');
    assert.ok(lensCaps.length >= 9, `Expected >= 9 registered lenses in capabilities.json, got ${lensCaps.length}`);
    for (const lens of lensCaps) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, lens.path)), true, `Missing lens path: ${lens.path}`);
    }
  });

  it('T3-11 (F09 + F06) invalidates downstream ACCEPTED DAG node when upstream A changes and blocks MERGE_READY (E27)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'a'), { recursive: true });
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'b'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'a', 'verify.log'), 'PASS A\n', 'utf8');
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'b', 'verify.log'), 'PASS B\n', 'utf8');
      },
      { t }
    );

    const sha = gitHeadSha(tmpRepo);
    writeJson(
      path.join(tmpRepo, '.stackpowers', 'runs', 'a', 'receipt.json'),
      buildEvidenceReceiptFixture({
        artifact: { kind: 'git-commit', identity: sha },
        artifacts: ['.stackpowers/runs/a/verify.log'],
      })
    );
    writeJson(
      path.join(tmpRepo, '.stackpowers', 'runs', 'b', 'receipt.json'),
      buildEvidenceReceiptFixture({
        artifact: { kind: 'git-commit', identity: sha },
        artifacts: ['.stackpowers/runs/b/verify.log'],
      })
    );

    const graphPath = path.join(tmpRepo, '.stackpowers', 'task-graph.json');
    const graph = buildTaskGraphFixture({
      nodes: [
        {
          id: 'A',
          title: 'Upstream schema contract',
          state: 'ACCEPTED',
          owner: 'worker-a',
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/a/receipt.json',
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Downstream consumer',
          state: 'ACCEPTED',
          owner: 'worker-b',
          branch: 'feat/b',
          worktree: null,
          depends_on: ['A'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/b/receipt.json',
          invalidated_by: [],
        },
      ],
    });
    assertValidSchema(graph, loadSchema('task-graph'), 'initial task-graph');
    writeJson(graphPath, graph);

    const invRes = runSp(
      ['graph', 'invalidate', '--graph', graphPath, '--id', 'A', '--reason', 'contract-rev-2', '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(invRes, 'T3-11 graph invalidate');
    assert.equal(invRes.status, 0, `Expected exit 0, got ${invRes.status}: ${invRes.stdout}`);
    assert.ok(
      Array.isArray(invRes.json?.invalidated) && invRes.json.invalidated.includes('B'),
      `Expected invalidated to include B, got ${JSON.stringify(invRes.json)}`
    );

    const updated = readJson(graphPath);
    assertValidSchema(updated, loadSchema('task-graph'), 'invalidated task-graph');
    const nodeB = updated.nodes.find((n) => n.id === 'B');
    assert.ok(nodeB, 'Node B missing after invalidation');
    assert.ok(nodeB.invalidated_by.includes('A'), `Expected B.invalidated_by to include A, got ${JSON.stringify(nodeB)}`);
    assert.notEqual(nodeB.state, 'ACCEPTED', 'Downstream node B must leave ACCEPTED upon upstream invalidation');

    const transRes = runSp(
      ['task', 'transition', '--graph', graphPath, '--id', 'B', '--to', 'MERGE_READY', '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(transRes, 'T3-11 task transition');
    assert.equal(transRes.status, 1, `Invalidated node B must not advance to MERGE_READY: ${transRes.stdout}`);
    assert.ok(transRes.json && typeof transRes.json === 'object', `Expected JSON from transRes: ${transRes.stdout}`);
    assert.notEqual(transRes.json.state, 'MERGE_READY', `Invalidated node B must not report MERGE_READY: ${transRes.stdout}`);
    assert.match(
      JSON.stringify(transRes.json),
      /invalidat|verify|re-?verify|blocked/i,
      `Expected invalidation/blocked diagnostic in transRes.json: ${transRes.stdout}`
    );
  });

  it('T3-12 (F09 + F09) saves 10-field checkpoint, reconciles git drift, and compiles byte-capped worker brief (E08)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({ id: 'cp-task', revision: 1 }));
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'runs', 'r1', 'receipt.json'),
          buildEvidenceReceiptFixture({ contract_id: 'cp-task', artifacts: ['.stackpowers/runs/r1/verify.log'] })
        );
      },
      { t }
    );

    const cpPath = path.join(tmpRepo, '.stackpowers', 'checkpoint.json');
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');

    const save1 = runSp(
      ['checkpoint', 'save', '--file', cpPath, '--repo', tmpRepo, '--contract', contractPath, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(save1, 'T3-12 save1');
    assert.equal(save1.status, 0, `Expected checkpoint save exit 0, got ${save1.status}: ${save1.stdout}`);
    assertValidSchema(readJson(cpPath), loadSchema('checkpoint'), 'saved checkpoint');

    // Mutate repo without committing -> reconcile must detect drift
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.js'), 'export const v = 2;\n', 'utf8');
    const recDirty = runSp(['checkpoint', 'reconcile', '--file', cpPath, '--repo', tmpRepo, '--json'], { cwd: tmpRepo });
    assertSpExecuted(recDirty, 'T3-12 reconcile dirty');
    assert.equal(recDirty.status, 1, `Expected exit 1 on git drift, got ${recDirty.status}: ${recDirty.stdout}`);
    assert.equal(recDirty.json?.reconciled, false);
    assert.ok(Array.isArray(recDirty.json?.drift) && recDirty.json.drift.length > 0);

    // Commit and re-save -> reconcile clean
    gitCommitAll(tmpRepo, 'feat: update app.js');
    const save2 = runSp(
      ['checkpoint', 'save', '--file', cpPath, '--repo', tmpRepo, '--contract', contractPath, '--json'],
      { cwd: tmpRepo }
    );
    assert.equal(save2.status, 0, save2.stdout);

    const recClean = runSp(['checkpoint', 'reconcile', '--file', cpPath, '--repo', tmpRepo, '--json'], { cwd: tmpRepo });
    assertSpExecuted(recClean, 'T3-12 reconcile clean');
    assert.equal(recClean.status, 0, recClean.stdout);
    assert.equal(recClean.json?.reconciled, true);
    assert.deepEqual(recClean.json?.drift, []);

    const briefRes = runSp(
      ['context', 'compile', '--task', 'cp-task', '--checkpoint', cpPath, '--max-bytes', '2048', '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(briefRes, 'T3-12 context compile');
    assert.equal(briefRes.status, 0, briefRes.stdout);
    assert.ok(typeof briefRes.json?.byte_count === 'number' && briefRes.json.byte_count <= 2048);
    assert.ok(typeof briefRes.json?.brief === 'string' && briefRes.json.brief.length > 0);
  });

  it('T3-13 (F09 + F15) routes deterministic tools to T0, emits "unavailable" for missing telemetry, and runs verify (E11, E21)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'contract.json'), buildContractFixture({ id: 't0-verify', revision: 1 }));
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'verify', 'run-verify.mjs'),
          "console.log(JSON.stringify({ verdict: 'PASS', scenario: 't0-tool' }));\n",
          'utf8'
        );
        writeJson(path.join(dir, 'metrics.json'), { duration_ms: 15 });
      },
      { t }
    );

    const metricsPath = path.join(tmpRepo, 'metrics.json');
    for (const risk of ['low', 'high']) {
      const br = runSp(['budget', 'route', '--step-type', 'tool', '--risk', risk, '--metrics', metricsPath, '--json'], {
        cwd: tmpRepo,
      });
      assertSpExecuted(br, `T3-13 budget route (${risk})`);
      assert.equal(br.status, 0, `Expected exit 0, got ${br.status}: ${br.stdout}`);
      assert.equal(br.json?.tier, 'T0');
      assert.equal(br.json?.executor, 'tool');
      assert.equal(br.json?.metrics?.tokens_in, 'unavailable');
      assert.equal(br.json?.metrics?.tokens_out, 'unavailable');
      assert.equal(br.json?.metrics?.cost_usd, 'unavailable');
    }

    const verifyRes = runSp(
      ['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', 'contract.json', '--repo', tmpRepo, '--json'],
      { cwd: tmpRepo }
    );
    assertSpExecuted(verifyRes, 'T3-13 verify run');
    assert.equal(verifyRes.status, 0, verifyRes.stdout);
    assert.equal(verifyRes.json?.verdict, 'PASS');
  });

  it('T3-14 (F10 + F06) invalidates integration readiness when PR head advances beyond verified SHA (E07)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({ id: 'pr-head', revision: 1 }));
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const x = 1;\n', 'utf8');
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'ci-pass.json'), { status: 'pass', checks: ['unit', 'e2e'] });
      },
      { t }
    );

    assert.equal(runCmd('git', ['checkout', '-b', 'feat/pr-1'], { cwd: tmpRepo }).status, 0);
    fs.writeFileSync(path.join(tmpRepo, 'src', 'index.mjs'), 'export const x = 2;\n', 'utf8');
    const sha1 = gitCommitAll(tmpRepo, 'feat: pr-1 commit 1');

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const ciPassPath = path.join(tmpRepo, '.stackpowers', 'ci-pass.json');

    const mk = runSp([
      'evidence',
      'create',
      '--contract-id',
      'pr-head',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'pr-1',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const checkFresh = runSp(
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
    assertSpExecuted(checkFresh, 'T3-14 fresh integration check');
    assert.equal(checkFresh.status, 0, checkFresh.stdout);
    assert.equal(checkFresh.json?.ready, true);
    assert.equal(checkFresh.json?.head_fresh, true);

    // Advance PR head to sha2
    fs.writeFileSync(path.join(tmpRepo, 'src', 'index.mjs'), 'export const x = 3;\n', 'utf8');
    gitCommitAll(tmpRepo, 'feat: pr-1 commit 2');

    const staleEvidence = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(staleEvidence, 'T3-14 check-freshness');
    assert.equal(staleEvidence.status, 1, staleEvidence.stdout);
    assert.equal(staleEvidence.json?.fresh, false);

    const checkStale = runSp(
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
    assertSpExecuted(checkStale, 'T3-14 stale integration check');
    assert.equal(checkStale.status, 1, checkStale.stdout);
    assert.equal(checkStale.json?.ready, false);
    assert.equal(checkStale.json?.head_fresh, false);
  });

  it('T3-15 (F10 + F09) blocks MERGED transition on trunk drift or failing CI and succeeds after rebase and green CI (E32)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({ id: 'ship-1', revision: 1, endpoint: 'merged', authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' } }));
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'feature.mjs'), 'export const f = 1;\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'trunk.mjs'), 'export const t = 1;\n', 'utf8');
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'ci-fail.json'), { status: 'fail', checks: ['unit'] });
        writeJson(path.join(dir, '.stackpowers', 'ci-pass.json'), { status: 'pass', checks: ['unit'] });
      },
      { t }
    );

    assert.equal(runCmd('git', ['checkout', '-b', 'feat/task-1'], { cwd: tmpRepo }).status, 0);
    fs.writeFileSync(path.join(tmpRepo, 'src', 'feature.mjs'), 'export const f = 2;\n', 'utf8');
    const featSha = gitCommitAll(tmpRepo, 'feat: task-1 work');

    // Advance main so trunk drifts ahead of feat/task-1
    assert.equal(runCmd('git', ['checkout', 'main'], { cwd: tmpRepo }).status, 0);
    fs.writeFileSync(path.join(tmpRepo, 'src', 'trunk.mjs'), 'export const t = 2;\n', 'utf8');
    gitCommitAll(tmpRepo, 'chore: advance main');
    assert.equal(runCmd('git', ['checkout', 'feat/task-1'], { cwd: tmpRepo }).status, 0);

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const graphPath = path.join(tmpRepo, '.stackpowers', 'task-graph.json');
    const ciFailPath = path.join(tmpRepo, '.stackpowers', 'ci-fail.json');
    const ciPassPath = path.join(tmpRepo, '.stackpowers', 'ci-pass.json');

    writeJson(
      graphPath,
      buildTaskGraphFixture({
        nodes: [
          {
            id: 'task-1',
            title: 'Task 1 merge',
            state: 'MERGE_READY',
            owner: 'worker-1',
            branch: 'feat/task-1',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/r1/receipt.json',
            invalidated_by: [],
          },
        ],
      })
    );

    const mk1 = runSp([
      'evidence',
      'create',
      '--contract-id',
      'ship-1',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'ship-1',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk1.status, 0, mk1.stdout);

    const blockedCheck = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        featSha,
        '--trunk',
        'main',
        '--endpoint',
        'merged',
        '--authority',
        'merged',
        '--ci',
        ciFailPath,
        '--receipt',
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(blockedCheck, 'T3-15 blocked check');
    assert.equal(blockedCheck.status, 1, blockedCheck.stdout);
    assert.ok(blockedCheck.json?.trunk_drift === true || blockedCheck.json?.ci_passed === false);

    const blockedTrans = runSp(
      [
        'task',
        'transition',
        '--graph',
        graphPath,
        '--id',
        'task-1',
        '--to',
        'MERGED',
        '--ci',
        ciFailPath,
        '--trunk',
        'main',
        '--repo',
        tmpRepo,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(blockedTrans, 'T3-15 blocked transition');
    assert.equal(blockedTrans.status, 1, blockedTrans.stdout);
    assert.ok(blockedTrans.json && typeof blockedTrans.json === 'object', `Expected JSON from blockedTrans: ${blockedTrans.stdout}`);
    assert.notEqual(blockedTrans.json.state, 'MERGED', `Blocked task-1 must not report MERGED: ${blockedTrans.stdout}`);
    assert.match(
      JSON.stringify(blockedTrans.json),
      /drift|ci|authority|integration|blocked/i,
      `Expected drift/CI/authority/blocked diagnostic in blockedTrans.json: ${blockedTrans.stdout}`
    );
    assert.equal(readJson(graphPath).nodes[0].state, 'MERGE_READY');

    // Merge main into feat/task-1, refresh receipt for new HEAD, and use ci-pass
    assert.equal(runCmd('git', ['merge', 'main', '--no-edit'], { cwd: tmpRepo }).status, 0);
    const rebasedSha = gitHeadSha(tmpRepo);
    const mk2 = runSp([
      'evidence',
      'create',
      '--contract-id',
      'ship-1',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'ship-1',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk2.status, 0, mk2.stdout);

    const readyCheck = runSp(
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
        receiptPath,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    assertSpExecuted(readyCheck, 'T3-15 ready check');
    assert.equal(readyCheck.status, 0, readyCheck.stdout);
    assert.equal(readyCheck.json?.ready, true);

    const recordMerge = () => runSp(
      [
        'task',
        'transition',
        '--graph',
        graphPath,
        '--id',
        'task-1',
        '--to',
        'MERGED',
        '--ci',
        ciPassPath,
        '--trunk',
        'main',
        '--repo',
        tmpRepo,
        '--json',
      ],
      { cwd: tmpRepo }
    );
    const premature = recordMerge();
    assertSpExecuted(premature, 'T3-15 reverse inclusion');
    assert.equal(premature.status, 1, premature.stdout);
    assert.match(premature.json.error, /not included.*main/i);
    assert.equal(readJson(graphPath).nodes[0].state, 'MERGE_READY');

    assert.equal(runCmd('git', ['checkout', 'main'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['merge', '--ff-only', 'feat/task-1'], { cwd: tmpRepo }).status, 0);
    assert.equal(gitHeadSha(tmpRepo), rebasedSha);
    const mergeTrans = recordMerge();
    assertSpExecuted(mergeTrans, 'T3-15 merge transition');
    assert.equal(mergeTrans.status, 0, mergeTrans.stdout);
    assert.equal(mergeTrans.json?.state || readJson(graphPath).nodes[0].state, 'MERGED');
  });

  it('T3-16 (F11 + F06) passes structural evals and detects sabotaged known-bad negative control (E19)', (t) => {
    const evalPass = runSp(['eval', 'run', '--tier', 'structural', '--json']);
    assertSpExecuted(evalPass, 'T3-16 eval structural');
    assert.equal(evalPass.status, 0, `Expected eval structural exit 0, got ${evalPass.status}: ${evalPass.stdout}`);
    assert.equal(evalPass.json?.failed, 0);
    assert.ok(typeof evalPass.json?.passed === 'number' && evalPass.json.passed > 0);

    const tmpCopy = makeTempDir('sp-e2e-sabotage-', { t });
    copyRepoSubset(tmpCopy, [...BASELINE_BUNDLE_PATHS, 'fixtures', 'evals']);

    const posSrc = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs');
    const posBin = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'bin', 'csv-export.mjs');
    const badSrc = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'src', 'csv-export.mjs');
    const badBin = path.join(tmpCopy, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'bin', 'csv-export.mjs');
    fs.copyFileSync(posSrc, badSrc);
    fs.copyFileSync(posBin, badBin);

    const evalFail = runSp(['eval', 'run', '--root', tmpCopy, '--filter', 'E06', '--json'], { cwd: tmpCopy });
    assertSpExecuted(evalFail, 'T3-16 eval sabotaged E06');
    assert.equal(evalFail.status, 1, `Expected sabotaged negative control to fail eval (exit 1): ${evalFail.stdout}`);
    assert.ok(typeof evalFail.json?.failed === 'number' && evalFail.json.failed >= 1);
  });

  it('T3-17 (F16 + F17) verifies adapter matrix honesty, OpenCode ESM import, and degraded host preflight (E10)', async () => {
    const matrixPath = path.join(REPO_ROOT, 'adapters', 'MATRIX.md');
    assert.equal(fs.existsSync(matrixPath), true, 'Missing adapters/MATRIX.md');
    const matrixText = fs.readFileSync(matrixPath, 'utf8');

    assert.match(matrixText, /claude.*manifest-and-hook-validated/i);
    assert.match(matrixText, /agy.*manifest-and-hook-validated.*unverified-live/i);
    assert.match(matrixText, /codex.*manifest-and-hook-validated.*unverified-live/i);
    assert.match(matrixText, /opencode.*unverified-live/i);
    assert.match(matrixText, /cursor.*unsupported/i);

    for (const host of ['claude', 'agy', 'codex', 'opencode']) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'adapters', host)), true, `Missing adapters/${host}/`);
    }

    const mod = await import(pathToFileURL(path.join(REPO_ROOT, 'index.js')).href);
    assert.ok(mod && typeof mod === 'object', 'index.js must import cleanly as ESM');

    for (const host of ['opencode', 'cursor']) {
      const pre = runSp(['route-preflight', '--prompt', 'fix bug', '--host', host, '--json']);
      assertSpExecuted(pre, `T3-17 host ${host}`);
      assert.ok(pre.status === 0 || pre.status === 2, `Unexpected status ${pre.status}`);
      assert.ok(pre.json && typeof pre.json === 'object', `T3-17 host ${host} must emit JSON: ${pre.stdout}`);
      assert.notEqual(pre.json.status, 'UNIMPLEMENTED', `T3-17 host ${host} must not be UNIMPLEMENTED: ${pre.stdout}`);
      if (pre.status === 0) {
        assert.ok(
          pre.json.host_capabilities && typeof pre.json.host_capabilities === 'object',
          `T3-17 host ${host} must include host_capabilities on exit 0: ${pre.stdout}`
        );
      }
      const cap = pre.json.host_capabilities?.[host];
      assert.notEqual(cap?.available, true, `${host} must never be reported as live available`);
      assert.ok(
        cap?.status === 'unverified-live' ||
          cap?.status === 'unsupported' ||
          cap?.available === false ||
          /unverified-live|unsupported|unavailable/i.test(JSON.stringify(pre.json)),
        `Expected honest degraded/unsupported status for ${host}: ${JSON.stringify(pre.json)}`
      );
    }
  });

  it('T3-18 (F16 + F18) builds a release bundle via tools/package-release.mjs that passes strict validation', (t) => {
    const outDir = makeTempDir('sp-e2e-pkg-', { t });
    const pkgScript = path.join(REPO_ROOT, 'tools', 'package-release.mjs');
    assert.equal(fs.existsSync(pkgScript), true, 'Missing tools/package-release.mjs');

    const pkgRes = runCmd(process.execPath, [pkgScript, '--out', outDir, '--json']);
    assert.equal(pkgRes.status, 0, `package-release.mjs failed: ${pkgRes.stderr || pkgRes.stdout}`);
    const bundleDir = pkgRes.json?.bundleDir || pkgRes.json?.bundle_dir || pkgRes.json?.dir || outDir;
    assert.equal(fs.existsSync(bundleDir), true, `Missing bundle directory: ${bundleDir}`);

    const licenseText = fs.readFileSync(path.join(bundleDir, 'LICENSE'), 'utf8');
    assert.match(licenseText, /MIT License/i);
    const upstreamText = fs.readFileSync(path.join(bundleDir, 'UPSTREAM.md'), 'utf8');
    assert.match(upstreamText, /obra\/superpowers/);
    assert.match(upstreamText, /cursor\/plugins\/pstack/);
    assert.equal(fs.existsSync(path.join(bundleDir, 'README.md')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'schemas')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'skills')), true);

    const val = runSp(['validate', '--root', bundleDir, '--strict', '--json']);
    assertSpExecuted(val, 'T3-18 validate bundle');
    assert.equal(val.status, 0, val.stdout);
    assert.equal(val.json?.valid, true);
  });

  it('T3-19 (F01 + F16) validates single-payload host hooks without duplicate injections or forbidden shell binaries', () => {
    const val = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(val, 'T3-19 validate');
    assert.equal(val.status, 0, val.stdout);
    assert.equal(val.json?.valid, true);

    const claudeHook = runHook('hooks/session-start.mjs', {
      env: { CLAUDE_PLUGIN_ROOT: REPO_ROOT },
    });
    assert.equal(claudeHook.status, 0, claudeHook.stderr);
    assert.match(claudeHook.json?.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);
    assert.equal(claudeHook.json?.additional_context, undefined);
    assert.equal(claudeHook.json?.injectSteps, undefined);

    const agyHook = runHook('hooks/session-start.mjs', {
      args: ['--agy'],
      env: { AGY_PLUGIN_ROOT: REPO_ROOT },
    });
    assert.equal(agyHook.status, 0, agyHook.stderr);
    const agyMsg = agyHook.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(agyMsg, /using-stackpowers/);
    assert.equal(agyHook.json?.hookSpecificOutput, undefined);
    assert.equal(agyHook.json?.additional_context, undefined);

    for (const rel of ['hooks/hooks.json', 'hooks.json']) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.match(raw, /\bnode\b/);
      assert.doesNotMatch(raw, /\b(bash|python3|jq|bun)\b/);
    }
  });

  it('T3-20 (F05 + F10) enforces contract endpoint & authority boundaries at integration check (E13)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'endpoint-auth',
            revision: 1,
            endpoint: 'merge-ready',
            authority: {
              allow_write: true,
              allow_merge: false,
              allow_deploy: false,
              allow_gate_change: false,
              owner: 'worker-1',
            },
          })
        );
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'ci-pass.json'), { status: 'pass', checks: ['unit'] });
      },
      { t }
    );

    const sha = gitHeadSha(tmpRepo);
    assert.equal(runCmd(process.execPath, ['verify/run-verify.mjs'], { cwd: tmpRepo }).status, 0);
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    const ciPassPath = path.join(tmpRepo, '.stackpowers', 'ci-pass.json');

    const mk = runSp([
      'evidence',
      'create',
      '--contract-id',
      'endpoint-auth',
      '--contract-revision',
      '1',
      '--repo',
      tmpRepo,
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'e13',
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
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const okCheck = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        sha,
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
    assertSpExecuted(okCheck, 'T3-20 merge-ready');
    assert.equal(okCheck.status, 0, okCheck.stdout);
    assert.equal(okCheck.json?.ready, true);
    assert.equal(okCheck.json?.authority_ok, true);
    assert.equal(okCheck.json?.allowed_endpoint, 'merge-ready');

    const blockedMerge = runSp(
      [
        'integration',
        'check',
        '--repo',
        tmpRepo,
        '--contract',
        contractPath,
        '--pr-head',
        sha,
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
    assertSpExecuted(blockedMerge, 'T3-20 merged blocked');
    assert.equal(blockedMerge.status, 1, blockedMerge.stdout);
    assert.equal(blockedMerge.json?.ready, false);
    assert.equal(blockedMerge.json?.authority_ok, false);
    assert.equal(blockedMerge.json?.requested_endpoint, 'merged');
  });
});
