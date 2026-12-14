import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  runSp,
  runHook,
  makeTempGitRepo,
  readJson,
  writeJson,
  parseSkillFrontmatter,
  loadSchema,
  assertValidSchema,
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

const CANONICAL_RIGORS = [
  'direct',
  'verified',
  'engineered',
  'orchestrated',
  'product-engineering',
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

describe('Tier 1 — F01: using-stackpowers adaptive meta-skill', () => {
  it('T1-F01-01 distinguishes Vietnamese search features with speed constraints from optimizing an existing query (E18/E28)', () => {
    const constrained = runSp([
      'route-preflight',
      '--prompt',
      'minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem',
      '--json',
    ]);
    assert.equal(constrained.status, 0, constrained.stderr);
    assert.equal(constrained.json.route, 'feature');
    assert.deepEqual(constrained.json.quality_constraints, ['performance']);
    assert.equal(constrained.json.clarification_needed, true);
    assert.ok(constrained.json.ambiguity_reasons.some((r) => /E18/.test(r)));
    assert.ok(constrained.json.notes.some((n) => /E28/.test(n)));
    assert.equal(constrained.json.write_allowed, true);
    assert.equal(constrained.json.endpoint, 'implement-and-verify');
    assert.equal(constrained.json.rigor, 'verified');

    const perfRes = runSp([
      'route-preflight', '--prompt', 'Tối ưu truy vấn tìm kiếm hiện tại đang chậm', '--json',
    ]);
    assert.equal(perfRes.status, 0, `Expected exit 0, got ${perfRes.status}. stderr=${perfRes.stderr}`);
    assert.ok(perfRes.json && typeof perfRes.json === 'object', `Expected JSON output. parseError=${perfRes.parseError?.message}`);
    assert.equal(perfRes.json.route, 'performance');
    assert.equal(perfRes.json.clarification_needed, true);
    assert.ok(perfRes.json.ambiguity_reasons?.some((r) => /E18/.test(r)), `Expected E18 ambiguity reason: ${perfRes.stdout}`);
    assert.ok(perfRes.json.notes?.some((n) => /E28/.test(n)), `Expected E28 search/query note: ${perfRes.stdout}`);
    assert.equal(perfRes.json.write_allowed, true);
    assert.equal(perfRes.json.endpoint, 'implement-and-verify');
    assert.ok(CANONICAL_RIGORS.includes(perfRes.json.rigor), `Unexpected rigor: ${perfRes.json.rigor}`);

    const featRes = runSp([
      'route-preflight',
      '--prompt',
      'minh dang muon trien khai chuc nang tim kiem san pham thong qua 1 thanh tim kiem',
      '--json',
    ]);
    assert.equal(featRes.status, 0, `Expected exit 0, got ${featRes.status}. stderr=${featRes.stderr}`);
    assert.ok(featRes.json && typeof featRes.json === 'object', `Expected JSON output. parseError=${featRes.parseError?.message}`);
    assert.equal(featRes.json.route, 'feature');
    assert.equal(featRes.json.clarification_needed, false);
    assert.ok(featRes.json.notes?.some((n) => /E28/.test(n)), `Expected E28 search note: ${featRes.stdout}`);
    assert.equal(featRes.json.write_allowed, true);
    assert.equal(featRes.json.endpoint, 'implement-and-verify');
    assert.ok(CANONICAL_RIGORS.includes(featRes.json.rigor), `Unexpected rigor: ${featRes.json.rigor}`);
  });

  it('T1-F01-02 emits single Claude Code SessionStart hookSpecificOutput without duplicate additional_context', () => {
    const res = runHook('hooks/session-start.mjs', {
      env: { CLAUDE_PLUGIN_ROOT: REPO_ROOT },
    });
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.ok(res.json && typeof res.json === 'object', 'Expected valid JSON from session-start hook');
    assert.equal(res.json.hookSpecificOutput?.hookEventName, 'SessionStart');
    const ctx = res.json.hookSpecificOutput?.additionalContext || '';
    assert.ok(ctx.includes('using-stackpowers'), 'Expected additionalContext to mention using-stackpowers');
    assert.ok(ctx.includes('10-Step Adaptive Router'), 'Expected additionalContext to include 10-Step Adaptive Router');
    assert.equal(res.json.additional_context, undefined, 'Must not emit duplicate top-level additional_context');
  });

  it('T1-F01-03 emits Antigravity injectSteps payload when invoked with --agy and AGY_PLUGIN_ROOT', () => {
    const res = runHook('hooks/session-start.mjs', {
      args: ['--agy'],
      env: { AGY_PLUGIN_ROOT: REPO_ROOT },
    });
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.ok(res.json && typeof res.json === 'object', 'Expected valid JSON from agy hook');
    assert.ok(Array.isArray(res.json.injectSteps), 'Expected injectSteps array');
    assert.equal(res.json.injectSteps.length, 1);
    const msg = res.json.injectSteps[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg.includes('using-stackpowers'), 'Expected agy systemMessage to mention using-stackpowers');
    assert.ok(msg.includes('You have Stackpowers.'), 'Expected agy systemMessage to include Stackpowers header');
    assert.equal(res.json.hookSpecificOutput, undefined, 'Must not emit Claude hookSpecificOutput in agy mode');
  });

  it('T1-F01-04 inspects repo context signals and host capabilities for search bar request', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'fixture-search-db',
          version: '1.0.0',
          dependencies: { express: '^4.0.0', pg: '^8.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'db.js'), 'export const query = () => [];\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'tests', 'db.test.mjs'), '// fixture test\n', 'utf8');
      },
      { t }
    );

    const res = runSp(['route-preflight', '--prompt', 'add search bar', '--repo', tmpRepo, '--json']);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.ok(res.json && typeof res.json === 'object', 'Expected JSON output');
    assert.equal(res.json.repo_context?.exists, true);
    assert.equal(res.json.repo_context?.hasGit, true);
    assert.equal(res.json.repo_context?.hasPackageJson, true);
    assert.equal(res.json.repo_context?.hasTests, true);
    assert.ok(res.json.repo_context?.signals?.includes('database'), 'Expected database signal');
    assert.ok(res.json.repo_context?.signals?.includes('api-or-ui'), 'Expected api-or-ui signal');
    assert.equal(res.json.host_capabilities?.node?.available, true);
    assert.equal(res.json.rigor, 'engineered');
  });

  it('T1-F01-05 verifies using-stackpowers SKILL.md 10-step router, progressive links, and strict validation', () => {
    const skillPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md');
    const parsed = parseSkillFrontmatter(skillPath);
    assert.equal(parsed.hasFrontmatter, true);
    assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
    assert.equal(parsed.frontmatter.name, 'using-stackpowers');
    assert.ok(parsed.frontmatter.description.length > 0);

    for (let step = 1; step <= 10; step += 1) {
      assert.match(parsed.body, new RegExp(`^${step}\\.\\s+`, 'm'), `Missing step ${step}. in SKILL.md`);
    }
    for (const rel of [
      'references/adaptive-router.md',
      'references/routes.md',
      'references/rigor-modes.md',
    ]) {
      assert.ok(parsed.body.includes(rel), `Expected link to ${rel} in SKILL.md`);
    }

    const res = runSp(['validate', '--strict', '--json']);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.valid, true);
  });
});

describe('Tier 1 — F02: 11 Adaptive Routes', () => {
  it('T1-F02-01 routes explanation prompt to read-only investigation with endpoint explain', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Explain how CSV parsing works in this repository',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.route, 'investigation');
    assert.equal(res.json?.write_allowed, false);
    assert.equal(res.json?.write_boundary, 'none');
    assert.equal(res.json?.endpoint, 'explain');
  });

  it('T1-F02-02 routes crash report to bug-fix with write_allowed true and verified rigor', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Fix crash when CSV row has trailing quote',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.route, 'bug-fix');
    assert.equal(res.json?.write_allowed, true);
    assert.equal(res.json?.rigor, 'verified');
  });

  it('T1-F02-03 routes diff review request to read-only review-only route', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Review this diff for regressions, do not edit code',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.route, 'review-only');
    assert.equal(res.json?.write_allowed, false);
    assert.equal(res.json?.write_boundary, 'none');
    assert.equal(res.json?.endpoint, 'review');
  });

  it('T1-F02-04 routes pr-finishing and program-orchestration with expected boundaries', () => {
    const prRes = runSp([
      'route-preflight',
      '--prompt',
      'Fix CI failure and make PR merge-ready',
      '--json',
    ]);
    assert.equal(prRes.status, 0, `pr-finishing failed: ${prRes.stderr}`);
    assert.equal(prRes.json?.route, 'pr-finishing');
    assert.equal(prRes.json?.endpoint, 'merge-ready');

    const orchRes = runSp([
      'route-preflight',
      '--prompt',
      'Orchestrate 3 dependent tasks across parallel PRs',
      '--json',
    ]);
    assert.equal(orchRes.status, 0, `program-orchestration failed: ${orchRes.stderr}`);
    assert.equal(orchRes.json?.route, 'program-orchestration');
    assert.equal(orchRes.json?.rigor, 'orchestrated');
    assert.equal(orchRes.json?.write_boundary, 'orchestrator-no-worker-code');
  });

  it('T1-F02-05 routes remaining 6 canonical routes cleanly and matches references/routes.md', () => {
    const routesDoc = fs.readFileSync(
      path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'references', 'routes.md'),
      'utf8'
    );
    for (const id of CANONICAL_ROUTES) {
      assert.ok(routesDoc.includes(`\`${id}\``), `routes.md must document canonical route ${id}`);
    }

    const cases = [
      { prompt: 'Add CSV column filter option', expectedRoute: 'feature' },
      { prompt: 'Refactor CSV parser into clean helper functions', expectedRoute: 'refactor' },
      { prompt: 'Optimize CSV export memory usage under 50ms baseline', expectedRoute: 'performance' },
      {
        prompt: 'Maintain stale feature-map after CSV library swap',
        expectedRoute: 'verifier-maintenance',
        expectedBoundary: 'harness-and-feature-map-only',
      },
      { prompt: 'Run bounded overnight autonomous loop for test cleanup', expectedRoute: 'autonomous-run' },
      {
        prompt: 'Evaluate skill routing behavior across eval suite',
        expectedRoute: 'workflow-eval',
        expectedBoundary: 'eval-artifacts-only',
      },
    ];

    for (const c of cases) {
      const res = runSp(['route-preflight', '--prompt', c.prompt, '--json']);
      assert.equal(res.status, 0, `Route ${c.expectedRoute} failed: ${res.stderr}`);
      assert.equal(res.json?.route, c.expectedRoute, `Prompt "${c.prompt}" routed to ${res.json?.route}`);
      assert.ok(CANONICAL_ROUTES.includes(res.json?.route));
      if (c.expectedBoundary) {
        assert.equal(res.json?.write_boundary, c.expectedBoundary);
      }
    }
  });
});

describe('Tier 1 — F03: 5 Progressive Rigor Modes', () => {
  it('T1-F03-01 selects direct rigor for trivial README typo fix', () => {
    const res = runSp(['route-preflight', '--prompt', 'Fix typo in README', '--json']);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.rigor, 'direct');
    const notesText = (res.json?.notes || []).join(' ');
    assert.match(notesText, /E01|trivial|direct|minimal/i);
  });

  it('T1-F03-02 selects verified rigor for standard single-module feature', () => {
    const res = runSp(['route-preflight', '--prompt', 'Add CSV header escaping', '--json']);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.rigor, 'verified');
    assert.equal(res.json?.route, 'feature');
  });

  it('T1-F03-03 selects engineered rigor for cross-service auth redesign', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Redesign auth token storage across services',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.rigor, 'engineered');
  });

  it('T1-F03-04 selects orchestrated rigor for multi-PR coordination', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Coordinate 4 dependent PRs for v2 API',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.rigor, 'orchestrated');
    assert.equal(res.json?.route, 'program-orchestration');
  });

  it('T1-F03-05 selects product-engineering rigor for multi-stakeholder portal design', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Design multi-tenant billing portal with stakeholders',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.rigor, 'product-engineering');
  });
});

describe('Tier 1 — F04: 9 Core Responsibilities, Frontmatter & Registry', () => {
  it('T1-F04-01 verifies all 9 core skill directories, frontmatter keys, registry entries, and sp validate --strict', () => {
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const capIds = new Set((registry.capabilities || []).map((c) => c.id));

    for (const id of CORE_RESPONSIBILITIES) {
      const skillFile = path.join(REPO_ROOT, 'skills', id, 'SKILL.md');
      assert.equal(fs.existsSync(skillFile), true, `Missing core skill file: ${skillFile}`);
      const parsed = parseSkillFrontmatter(skillFile);
      assert.equal(parsed.hasFrontmatter, true, `Missing frontmatter in ${skillFile}`);
      assert.deepEqual([...parsed.keys].sort(), ['description', 'name'], `Invalid frontmatter keys in ${id}`);
      assert.equal(parsed.frontmatter.name, id, `Frontmatter name mismatch for ${id}`);
      assert.ok(capIds.has(id), `Core capability "${id}" missing from registry/capabilities.json`);
    }

    const res = runSp(['validate', '--strict', '--json']);
    assert.equal(res.status, 0, `sp validate --strict failed: ${res.stderr}`);
    assert.equal(res.json?.valid, true);
  });

  it('T1-F04-02 validates frame-task and design-architecture in capabilities registry and on disk', () => {
    const capSchema = loadSchema('capabilities');
    const itemSchema = capSchema.properties.capabilities.items;
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    assertValidSchema(registry, capSchema, 'registry/capabilities.json');

    for (const id of ['frame-task', 'design-architecture']) {
      const entry = registry.capabilities.find((c) => c.id === id);
      assert.ok(entry, `Missing capability "${id}" in registry/capabilities.json`);
      assertValidSchema(entry, itemSchema, id);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, entry.path)), true, `Missing file on disk: ${entry.path}`);
    }
  });

  it('T1-F04-03 validates design-verification and execute-work in capabilities registry and on disk', () => {
    const capSchema = loadSchema('capabilities');
    const itemSchema = capSchema.properties.capabilities.items;
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));

    for (const id of ['design-verification', 'execute-work']) {
      const entry = registry.capabilities.find((c) => c.id === id);
      assert.ok(entry, `Missing capability "${id}" in registry/capabilities.json`);
      assertValidSchema(entry, itemSchema, id);
      assert.ok(entry.routes.length >= 1);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, entry.path)), true, `Missing file on disk: ${entry.path}`);
    }
  });

  it('T1-F04-04 validates review-work and finish-work routes and disk paths', () => {
    const capSchema = loadSchema('capabilities');
    const itemSchema = capSchema.properties.capabilities.items;
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));

    const reviewWork = registry.capabilities.find((c) => c.id === 'review-work');
    assert.ok(reviewWork, 'Missing capability "review-work"');
    assertValidSchema(reviewWork, itemSchema, 'review-work');
    assert.ok(reviewWork.routes.includes('review-only'), 'review-work must support review-only route');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, reviewWork.path)), true, `Missing file: ${reviewWork.path}`);

    const finishWork = registry.capabilities.find((c) => c.id === 'finish-work');
    assert.ok(finishWork, 'Missing capability "finish-work"');
    assertValidSchema(finishWork, itemSchema, 'finish-work');
    assert.ok(finishWork.routes.includes('pr-finishing'), 'finish-work must support pr-finishing route');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, finishWork.path)), true, `Missing file: ${finishWork.path}`);
  });

  it('T1-F04-05 validates orchestrate-program and improve-workflow routes and disk paths', () => {
    const capSchema = loadSchema('capabilities');
    const itemSchema = capSchema.properties.capabilities.items;
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));

    const orch = registry.capabilities.find((c) => c.id === 'orchestrate-program');
    assert.ok(orch, 'Missing capability "orchestrate-program"');
    assertValidSchema(orch, itemSchema, 'orchestrate-program');
    assert.ok(orch.routes.includes('program-orchestration'), 'orchestrate-program must support program-orchestration');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, orch.path)), true, `Missing file: ${orch.path}`);

    const improve = registry.capabilities.find((c) => c.id === 'improve-workflow');
    assert.ok(improve, 'Missing capability "improve-workflow"');
    assertValidSchema(improve, itemSchema, 'improve-workflow');
    assert.ok(improve.routes.includes('workflow-eval'), 'improve-workflow must support workflow-eval');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, improve.path)), true, `Missing file: ${improve.path}`);
  });
});
