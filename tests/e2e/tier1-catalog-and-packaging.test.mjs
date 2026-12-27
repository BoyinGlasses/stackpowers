import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPO_ROOT,
  normalizePath,
  readJson,
  writeJson,
  makeTempDir,
  makeTempGitRepo,
  seedGateVerifier,
  runCmd,
  runSp,
  runHook,
  gitHeadSha,
  parseSkillFrontmatter,
  loadSchema,
  assertValidSchema,
  buildContractFixture,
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

function assertSpCommandImplemented(res, label = 'sp') {
  assertSpExecuted(res, label);
  assert.notEqual(
    res.json?.status,
    'UNIMPLEMENTED',
    `${label}: command returned status=UNIMPLEMENTED (${res.json?.message || res.stdout})`
  );
  assert.doesNotMatch(
    `${res.stdout}\n${res.stderr}`,
    /reserved for a later milestone|not implemented in M1/i,
    `${label}: command is still a reserved stub`
  );
}

function assertHostBinarySuccess(res, label = 'host') {
  assert.equal(res.error, null, `${label}: binary spawn error: ${res.error?.message}`);
  assert.equal(res.signal, null, `${label}: binary terminated with signal ${res.signal}`);
  assert.ok(
    res.json && typeof res.json === 'object',
    `${label}: expected JSON on stdout (parseError=${res.parseError?.message}, stdout=${res.stdout}, stderr=${res.stderr})`
  );
}

function listMarkdownFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  const re = /\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = re.exec(markdown)) !== null) {
    const raw = match[1].trim().split(/\s+/)[0];
    if (!raw || /^(https?:|mailto:|#)/i.test(raw)) continue;
    const clean = raw.split('#')[0];
    if (clean) links.push(clean);
  }
  return links;
}

function findMatchingArtifact(dir, candidates) {
  if (!fs.existsSync(dir)) return null;
  const files = listMarkdownFilesRecursive(dir);
  for (const cand of candidates) {
    const exact = path.join(dir, `${cand}.md`);
    if (fs.existsSync(exact)) return exact;
    const byBasename = files.find((f) => path.basename(f, '.md') === cand);
    if (byBasename) return byBasename;
  }
  return null;
}

const CORE_PLAYBOOKS = [
  'architecture-spike',
  'test-driven-development',
  'systematic-debugging',
  'create-verifier',
  'maintain-verifier',
  'formal-verification',
  'blast-radius',
  'deslop',
  'compare-solutions',
  'checkpoint-resume',
  'ship-pr-stack',
  'evaluate-workflow',
];

const CANONICAL_PRINCIPLES = [
  'laziness-protocol',
  'subtract-before-add',
  'foundational-thinking',
  'model-the-domain',
  'attack-the-premise',
  'build-the-lever',
  'prove-it-works',
  'test-behavior',
  'verifiable-units',
  'explain-the-number',
  'context-discipline',
  'encode-lessons',
];

const CROSS_CUTTING_POLICIES = [
  'verification-first',
  'scope-integrity',
  'evidence-over-claims',
  'simplicity-by-default',
  'context-discipline',
  'bounded-autonomy',
  'separation-of-authority',
  'correct-at-the-source',
];

const COMPOSABLE_LENSES = [
  ['intent-alignment'],
  ['scope-integrity'],
  ['correctness'],
  ['architecture'],
  ['verification-gap'],
  ['regression-blast-radius', 'blast-radius', 'regression'],
  ['security'],
  ['performance'],
  ['simplicity'],
];

const LOGICAL_ROLES = [
  ['orchestrator'],
  ['architect'],
  ['worker', 'worker-owner'],
  ['verifier'],
  ['reviewer'],
  ['integration'],
  ['evaluator'],
];

describe('Tier 1 — F12: Playbooks (12 core + 9 route)', () => {
  it('T1-F12-01 provides all 12 core playbooks under playbooks/ and registers them in capabilities.json', () => {
    const playbooksDir = path.join(REPO_ROOT, 'playbooks');
    assert.equal(fs.existsSync(playbooksDir), true, 'playbooks/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const pbEntries = reg.capabilities.filter((c) => c.kind === 'playbook');
    assert.ok(pbEntries.length >= CORE_PLAYBOOKS.length, `Expected >= ${CORE_PLAYBOOKS.length} playbook entries in registry`);

    for (const name of CORE_PLAYBOOKS) {
      const file = findMatchingArtifact(playbooksDir, [name]);
      assert.ok(file, `Missing core playbook file playbooks/${name}.md`);
      const body = fs.readFileSync(file, 'utf8').trim();
      assert.ok(body.length > 80, `Core playbook ${name} is unexpectedly empty`);
      const entry = pbEntries.find((c) => c.id === name || normalizePath(c.path).endsWith(`/${name}.md`));
      assert.ok(entry, `Core playbook "${name}" missing from registry/capabilities.json with kind="playbook"`);
    }
  });

  it('T1-F12-02 playbooks compose conditional steps referencing canonical skills without duplicating SKILL.md bodies', () => {
    const playbooksDir = path.join(REPO_ROOT, 'playbooks');
    assert.equal(fs.existsSync(playbooksDir), true, 'playbooks/ directory must exist');

    const entrypointSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'), 'utf8');
    const entrypointSnippet = entrypointSkill.split(/\r?\n/).slice(12, 22).join('\n').trim();

    const checkpointFile = findMatchingArtifact(playbooksDir, ['checkpoint-resume']);
    assert.ok(checkpointFile, 'Missing playbooks/checkpoint-resume.md');
    const checkpointText = fs.readFileSync(checkpointFile, 'utf8');
    assert.match(checkpointText, /sp\s+checkpoint|checkpoint/i);
    assert.match(checkpointText, /when|if|condition|step/i);

    const shipStackFile = findMatchingArtifact(playbooksDir, ['ship-pr-stack']);
    assert.ok(shipStackFile, 'Missing playbooks/ship-pr-stack.md');
    const shipStackText = fs.readFileSync(shipStackFile, 'utf8');
    assert.match(shipStackText, /sp\s+integration|git|authority/i);

    for (const mdFile of listMarkdownFilesRecursive(playbooksDir)) {
      const text = fs.readFileSync(mdFile, 'utf8');
      if (entrypointSnippet.length > 40) {
        assert.equal(
          text.includes(entrypointSnippet),
          false,
          `${normalizePath(path.relative(REPO_ROOT, mdFile))} duplicates SKILL.md prose instead of referencing canonical skills`
        );
      }
    }
  });

  it('T1-F12-03 provides >= 9 route playbooks covering adaptive routes without forcing heavy SDLC into direct/review-only', () => {
    const playbooksDir = path.join(REPO_ROOT, 'playbooks');
    assert.equal(fs.existsSync(playbooksDir), true, 'playbooks/ directory must exist');

    const routeFiles = listMarkdownFilesRecursive(playbooksDir).filter((f) =>
      /^route-.*\.md$/i.test(path.basename(f))
    );
    assert.ok(routeFiles.length >= 9, `Expected >= 9 route-*.md playbooks, found ${routeFiles.length}`);

    for (const requiredRoutePb of [
      'route-program-orchestration.md',
      'route-pr-finishing.md',
      'route-autonomous-run.md',
      'route-workflow-eval.md',
    ]) {
      assert.ok(
        routeFiles.some((f) => path.basename(f) === requiredRoutePb),
        `Missing required route playbook playbooks/${requiredRoutePb}`
      );
    }

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const coveredRoutes = new Set();
    for (const rf of routeFiles) {
      const body = fs.readFileSync(rf, 'utf8').trim();
      assert.ok(body.length > 80, `Route playbook ${path.basename(rf)} is unexpectedly empty`);
      const rel = normalizePath(path.relative(REPO_ROOT, rf));
      const entry = reg.capabilities.find((c) => c.kind === 'playbook' && normalizePath(c.path) === rel);
      assert.ok(entry, `Route playbook ${rel} must be registered in capabilities.json with kind="playbook"`);
      assert.ok(Array.isArray(entry.routes) && entry.routes.length >= 1, `Route playbook ${rel} needs routes[]`);
      for (const r of entry.routes) coveredRoutes.add(r);
    }
    assert.ok(coveredRoutes.size >= 9, `Route playbooks must cover >= 9 distinct routes, got ${coveredRoutes.size}`);

    const reviewOnlyFile = routeFiles.find((f) => /review-only/i.test(path.basename(f)));
    if (reviewOnlyFile) {
      const txt = fs.readFileSync(reviewOnlyFile, 'utf8');
      assert.doesNotMatch(txt, /must\s+implement|mandatory\s+tdd/i, 'review-only playbook must not mandate code writes');
    }
  });

  it('T1-F12-04 validates every playbook entry in capabilities.json against capabilities.schema.json and disk path', () => {
    const schema = loadSchema('capabilities');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    assertValidSchema(reg, schema, 'registry/capabilities.json');

    const playbooks = reg.capabilities.filter((c) => c.kind === 'playbook');
    assert.ok(playbooks.length >= 21, `Expected >= 21 playbooks (12 core + 9 route), got ${playbooks.length}`);

    for (const pb of playbooks) {
      assertValidSchema(pb, schema.properties.capabilities.items, `playbook:${pb.id}`);
      const abs = path.join(REPO_ROOT, pb.path);
      assert.equal(fs.existsSync(abs), true, `Registered playbook path missing on disk: ${pb.path}`);
    }
  });

  it('T1-F12-05 verifies playbooks/*.md links and passes sp validate --strict --json', () => {
    const playbooksDir = path.join(REPO_ROOT, 'playbooks');
    assert.equal(fs.existsSync(playbooksDir), true, 'playbooks/ directory must exist');
    const mdFiles = listMarkdownFilesRecursive(playbooksDir);
    assert.ok(mdFiles.length >= 21, `Expected >= 21 playbook markdown files, got ${mdFiles.length}`);

    for (const mdFile of mdFiles) {
      for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
        const resolved = path.resolve(path.dirname(mdFile), link);
        assert.equal(fs.existsSync(resolved), true, `Broken link in ${mdFile}: ${link}`);
      }
    }

    const res = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(res, 'T1-F12-05');
    assert.equal(res.status, 0, `sp validate --strict failed: ${res.stdout}\n${res.stderr}`);
    assert.equal(res.json?.valid, true);
    assert.deepEqual(res.json?.errors, []);
    assert.deepEqual(res.json?.warnings, []);
  });
});

describe('Tier 1 — F13: Principles (12), Policies (8) & Lenses (9)', () => {
  it('T1-F13-01 provides all 12 canonical principles under principles/ and registers them in capabilities.json', () => {
    const dir = path.join(REPO_ROOT, 'principles');
    assert.equal(fs.existsSync(dir), true, 'principles/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const principleEntries = reg.capabilities.filter((c) => c.kind === 'principle');
    assert.ok(principleEntries.length >= 12, `Expected >= 12 principle entries, got ${principleEntries.length}`);

    for (const id of CANONICAL_PRINCIPLES) {
      const file = findMatchingArtifact(dir, [id]);
      assert.ok(file, `Missing principle file principles/${id}.md`);
      const entry = principleEntries.find((c) => c.id === id || normalizePath(c.path).endsWith(`/${id}.md`));
      assert.ok(entry, `Principle "${id}" missing from registry/capabilities.json`);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, entry.path)), true, `Missing path ${entry.path}`);
    }
  });

  it('T1-F13-02 documents all 8 cross-cutting policies under principles/ and registers them cleanly', () => {
    const dir = path.join(REPO_ROOT, 'principles');
    assert.equal(fs.existsSync(dir), true, 'principles/ directory must exist');

    const allMd = listMarkdownFilesRecursive(dir);
    assert.ok(allMd.length >= 12, 'principles/ must contain principle and policy docs');
    const combinedText = allMd.map((f) => fs.readFileSync(f, 'utf8')).join('\n').toLowerCase();

    for (const policy of CROSS_CUTTING_POLICIES) {
      const hasDoc =
        Boolean(findMatchingArtifact(dir, [policy, `policy-${policy}`])) ||
        combinedText.includes(policy.toLowerCase()) ||
        combinedText.includes(policy.replace(/-/g, ' '));
      assert.equal(hasDoc, true, `Cross-cutting policy "${policy}" must be documented under principles/`);
    }

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const policyCap = reg.capabilities.filter(
      (c) => (c.kind === 'principle' || c.kind === 'reference') && /polic|principles/i.test(`${c.id} ${c.path}`)
    );
    assert.ok(policyCap.length >= 1, 'Policies must be registered/referenced in capabilities.json');
  });

  it('T1-F13-03 provides all 9 composable review lenses under lenses/ and registers them with kind="lens"', () => {
    const dir = path.join(REPO_ROOT, 'lenses');
    assert.equal(fs.existsSync(dir), true, 'lenses/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const lensEntries = reg.capabilities.filter((c) => c.kind === 'lens');
    assert.ok(lensEntries.length >= 9, `Expected >= 9 lens entries in registry, got ${lensEntries.length}`);

    for (const aliases of COMPOSABLE_LENSES) {
      const file = findMatchingArtifact(dir, aliases);
      assert.ok(file, `Missing review lens file under lenses/ for [${aliases.join(' | ')}]`);
      const entry = lensEntries.find((c) =>
        aliases.some((a) => c.id === a || c.id === `lens-${a}` || normalizePath(c.path).endsWith(`/${a}.md`))
      );
      assert.ok(entry, `Review lens [${aliases.join(' | ')}] missing from registry/capabilities.json with kind="lens"`);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, entry.path)), true, `Missing lens file ${entry.path}`);
    }
  });

  it('T1-F13-04 principles and lenses remain non-workflow guidance that never auto-authorize writes or broad refactors', () => {
    const principlesDir = path.join(REPO_ROOT, 'principles');
    const lensesDir = path.join(REPO_ROOT, 'lenses');
    assert.equal(fs.existsSync(principlesDir), true, 'principles/ directory must exist');
    assert.equal(fs.existsSync(lensesDir), true, 'lenses/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    for (const c of reg.capabilities) {
      if (normalizePath(c.path).startsWith('principles/') || normalizePath(c.path).startsWith('lenses/')) {
        assert.ok(
          ['principle', 'lens', 'reference'].includes(c.kind),
          `${c.id} must use non-workflow kind (principle|lens|reference), got ${c.kind}`
        );
      }
    }

    const principlesText = listMarkdownFilesRecursive(principlesDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    assert.match(
      principlesText,
      /not\s+(?:permission|authorization)|never\s+auto(?:matically)?\s+authoriz|broad\s+refactor|extra\s+work/i,
      'principles/ must explicitly state that reading principles never auto-authorizes extra work or broad refactors'
    );
  });

  it('T1-F13-05 validates all principle and lens registry entries against schema and sp validate --strict --json', () => {
    const schema = loadSchema('capabilities');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const targets = reg.capabilities.filter((c) => c.kind === 'principle' || c.kind === 'lens');
    assert.ok(targets.length >= 21, `Expected >= 21 principle + lens entries, got ${targets.length}`);

    for (const item of targets) {
      assertValidSchema(item, schema.properties.capabilities.items, `${item.kind}:${item.id}`);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, item.path)), true, `Missing path ${item.path}`);
    }

    const res = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(res, 'T1-F13-05');
    assert.equal(res.status, 0);
    assert.equal(res.json?.valid, true);
  });
});

describe('Tier 1 — F14: Logical Roles (7) & Authority Boundaries', () => {
  it('T1-F14-01 provides all 7 logical roles under roles/ and registers them with kind="role"', () => {
    const dir = path.join(REPO_ROOT, 'roles');
    assert.equal(fs.existsSync(dir), true, 'roles/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const roleEntries = reg.capabilities.filter((c) => c.kind === 'role');
    assert.equal(roleEntries.length, 7, `Expected exactly 7 kind="role" entries, got ${roleEntries.length}`);

    for (const aliases of LOGICAL_ROLES) {
      const file = findMatchingArtifact(dir, aliases);
      assert.ok(file, `Missing logical role doc under roles/ for [${aliases.join(' | ')}]`);
      const entry = roleEntries.find((c) =>
        aliases.some((a) => c.id === a || normalizePath(c.path).endsWith(`/${a}.md`))
      );
      assert.ok(entry, `Logical role [${aliases.join(' | ')}] missing from registry/capabilities.json`);
      assert.equal(fs.existsSync(path.join(REPO_ROOT, entry.path)), true, `Missing role path ${entry.path}`);
    }
  });

  it('T1-F14-02 each role specifies explicit responsibilities and authority boundaries', () => {
    const dir = path.join(REPO_ROOT, 'roles');
    assert.equal(fs.existsSync(dir), true, 'roles/ directory must exist');

    const checks = [
      { aliases: ['worker', 'worker-owner'], pattern: /cannot.*gate|self-approv|independent\s+acceptance/i },
      { aliases: ['verifier'], pattern: /no\s+editing\s+product|cannot\s+edit\s+product|force\s+pass/i },
      { aliases: ['orchestrator'], pattern: /no\s+direct\s+implementation|program\s+mode/i },
      { aliases: ['reviewer'], pattern: /no\s+new\s+requirements|nice-to-have/i },
      { aliases: ['integration'], pattern: /no\s+bypass|CI|authority/i },
      { aliases: ['evaluator'], pattern: /no\s+silent|acceptance\s+polic/i },
      { aliases: ['architect'], pattern: /no\s+unilateral|redesign/i },
    ];

    for (const chk of checks) {
      const file = findMatchingArtifact(dir, chk.aliases);
      assert.ok(file, `Missing role file for [${chk.aliases.join(' | ')}]`);
      const text = fs.readFileSync(file, 'utf8');
      assert.match(text, chk.pattern, `Role ${path.basename(file)} missing authority boundary clause`);
    }
  });

  it('T1-F14-03 roles documentation explicitly states role declarations do not prove OS sandbox or actor independence', () => {
    const dir = path.join(REPO_ROOT, 'roles');
    assert.equal(fs.existsSync(dir), true, 'roles/ directory must exist');
    const combined = listMarkdownFilesRecursive(dir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    assert.match(
      combined,
      /does\s+not\s+prove\s+(?:host\s+permissions|actor\s+independence)|not\s+(?:an?\s+)?(?:OS|security)\s+sandbox/i,
      'roles/ must honestly state that role declarations do not prove host permissions, OS sandbox, or actor independence'
    );
  });

  it('T1-F14-04 models sub-coordinator as an Orchestrator instance (strictly 7 roles, no 8th persona)', () => {
    const dir = path.join(REPO_ROOT, 'roles');
    assert.equal(fs.existsSync(dir), true, 'roles/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const roleEntries = reg.capabilities.filter((c) => c.kind === 'role');
    assert.equal(roleEntries.length, 7, `Must have strictly 7 logical roles, got ${roleEntries.length}`);

    const combined = listMarkdownFilesRecursive(dir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    assert.match(
      combined,
      /sub-?coordinator.*orchestrator|instance\s+of\s+(?:the\s+)?orchestrator/i,
      'roles/ must document sub-coordinator as an instance of Orchestrator'
    );
  });

  it('T1-F14-05 validates all 7 role entries against capabilities.schema.json and sp validate --strict --json', () => {
    const schema = loadSchema('capabilities');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const roleEntries = reg.capabilities.filter((c) => c.kind === 'role');
    assert.equal(roleEntries.length, 7);

    for (const r of roleEntries) {
      assertValidSchema(r, schema.properties.capabilities.items, `role:${r.id}`);
    }

    const res = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(res, 'T1-F14-05');
    assert.equal(res.status, 0);
    assert.equal(res.json?.valid, true);
  });
});

describe('Tier 1 — F15: Deterministic Tools & sp CLI (bin/sp.mjs)', () => {
  it('T1-F15-01 sp --help documents all 13 canonical command groups as active CLI commands', () => {
    const res = runSp(['--help']);
    assertSpExecuted(res, 'T1-F15-01');
    assert.equal(res.status, 0, `Expected sp --help exit 0, got ${res.status}`);

    const expectedCommands = [
      'validate',
      'route-preflight',
      'evidence',
      'gate',
      'scope',
      'verify',
      'checkpoint',
      'context',
      'budget',
      'task',
      'graph',
      'integration',
      'eval',
    ];
    for (const cmd of expectedCommands) {
      assert.match(
        res.stdout,
        new RegExp(`\\b${cmd}\\b`),
        `sp --help output missing canonical command "${cmd}"`
      );
    }
    assert.doesNotMatch(res.stdout, /UNIMPLEMENTED/, 'sp --help should document active implemented commands');
  });

  it('T1-F15-02 all 13 sp CLI command groups emit structured --json and are genuinely implemented', (t) => {
    const repo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir, 'verify.mjs');
        fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'verify.log'), 'PASS: ok\n', 'utf8');
      },
      { t }
    );
    const head = gitHeadSha(repo);
    assert.equal(runCmd(process.execPath, ['verify.mjs'], { cwd: repo }).status, 0);
    const contractPath = path.join(repo, '.stackpowers', 'contract.json');
    writeJson(
      contractPath,
      buildContractFixture({
        verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
      })
    );
    const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

    const vRes = runSp(['validate', '--json']);
    assertSpExecuted(vRes, 'validate');
    assert.equal(vRes.status, 0);
    assert.equal(vRes.json?.valid, true);

    const rRes = runSp(['route-preflight', '--prompt', 'Fix CSV quote bug', '--repo', repo, '--json']);
    assertSpExecuted(rRes, 'route-preflight');
    assert.equal(rRes.status, 0);
    assert.equal(rRes.json?.route, 'bug-fix');

    const ecRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-fixture-01',
      '--contract-revision',
      '1',
      '--repo',
      repo,
      '--artifact-identity',
      head,
      '--verifier-id',
      'project-verifier',
      '--verifier-path',
      path.join(repo, 'verify.mjs'),
      '--scenario',
      'csv-e2e',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      'verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(ecRes, 'evidence create');
    assert.equal(ecRes.status, 0);
    assert.equal(ecRes.json?.valid, true);
    assert.equal(fs.existsSync(receiptPath), true);

    const evRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', repo, '--json']);
    assertSpExecuted(evRes, 'evidence validate');
    assert.equal(evRes.status, 0);
    assert.equal(evRes.json?.valid, true);

    const efRes = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--json',
    ]);
    assertSpExecuted(efRes, 'evidence check-freshness');
    assert.equal(efRes.status, 0);
    assert.equal(efRes.json?.fresh, true);

    const gRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      repo,
      '--json',
    ]);
    assertSpExecuted(gRes, 'gate evaluate');
    assert.equal(gRes.status, 0);
    assert.equal(gRes.json?.verdict, 'PASS');

    const m2ToM5Probes = [
      ['scope', 'review', '--contract', contractPath, '--repo', repo, '--json'],
      ['verify', 'run', '--driver', 'node', '--json'],
      ['checkpoint', 'load', '--repo', repo, '--json'],
      ['context', 'compile', '--task', 'task-1', '--json'],
      ['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--json'],
      ['task', 'list', '--json'],
      ['graph', 'status', '--json'],
      ['integration', 'check', '--repo', repo, '--json'],
      ['eval', 'run', '--tier', 'structural', '--json'],
    ];

    for (const args of m2ToM5Probes) {
      const pRes = runSp(args);
      assertSpCommandImplemented(pRes, `sp ${args[0]}`);
      assert.ok(pRes.json && typeof pRes.json === 'object', `sp ${args[0]} must emit valid JSON`);
    }
  });

  it('T1-F15-03 non---json mode emits human-readable summary lines with status and paths', (t) => {
    const repo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        fs.writeFileSync(path.join(dir, 'verify.log'), 'ok\n', 'utf8');
      },
      { t }
    );
    const head = gitHeadSha(repo);
    assert.equal(runCmd(process.execPath, ['verify/run-verify.mjs'], { cwd: repo }).status, 0);
    const contractPath = path.join(repo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
    writeJson(contractPath, buildContractFixture());

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-fixture-01',
      '--contract-revision',
      '1',
      '--repo',
      repo,
      '--artifact-identity',
      head,
      '--verifier-id',
      'project-verifier',
      '--verifier-path',
      path.join(repo, 'verify/run-verify.mjs'),
      '--scenario',
      'human-mode',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      'verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--out',
      receiptPath,
    ]);
    assertSpExecuted(createRes, 'evidence create human');
    assert.equal(createRes.status, 0);
    assert.notEqual(createRes.parseError, null, 'Human output must not be raw JSON');
    assert.match(createRes.stdout, /valid=true/i);

    const valRes = runSp(['validate']);
    assertSpExecuted(valRes, 'validate human');
    assert.equal(valRes.status, 0);
    assert.notEqual(valRes.parseError, null);
    assert.match(valRes.stdout, /PASS/);

    const routeRes = runSp(['route-preflight', '--prompt', 'Explain CSV parsing']);
    assertSpExecuted(routeRes, 'route-preflight human');
    assert.equal(routeRes.status, 0);
    assert.notEqual(routeRes.parseError, null);
    assert.match(routeRes.stdout, /route=/);

    const gateRes = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repo]);
    assertSpExecuted(gateRes, 'gate human');
    assert.equal(gateRes.status, 0);
    assert.notEqual(gateRes.parseError, null);
    assert.match(gateRes.stdout, /verdict=PASS/);
  });

  it('T1-F15-04 enforces zero third-party runtime dependencies and zero node_modules', () => {
    const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
    assert.equal(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, true, 'dependencies must be empty');
    assert.equal(
      !pkg.devDependencies || Object.keys(pkg.devDependencies).length === 0,
      true,
      'devDependencies must be empty'
    );
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'node_modules')), false, 'node_modules/ must not exist');

    const jsFiles = [path.join(REPO_ROOT, 'bin', 'sp.mjs')];
    const libDir = path.join(REPO_ROOT, 'tools', 'lib');
    if (fs.existsSync(libDir)) {
      for (const f of fs.readdirSync(libDir)) {
        if (f.endsWith('.mjs')) jsFiles.push(path.join(libDir, f));
      }
    }
    const importPatterns = [
      /(?:^|[;\r\n])\s*import\s+(?:[^'";]*?\bfrom\s+)?['"]([^'"]+)['"]/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    for (const file of jsFiles) {
      const code = fs.readFileSync(file, 'utf8');
      for (const importRe of importPatterns) {
        importRe.lastIndex = 0;
        let m;
        while ((m = importRe.exec(code)) !== null) {
          const spec = m[1];
          assert.ok(
            spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
            `${normalizePath(path.relative(REPO_ROOT, file))} imports forbidden external specifier "${spec}"`
          );
        }
      }
    }
  });

  it('T1-F15-05 validates package.json ESM bin.sp entrypoint, Node >=20 engine, and syntax check', () => {
    const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.bin?.sp, './bin/sp.mjs');
    assert.match(String(pkg.engines?.node || ''), />=\s*20/);

    const binPath = path.join(REPO_ROOT, 'bin', 'sp.mjs');
    assert.equal(fs.existsSync(binPath), true);
    const firstLine = fs.readFileSync(binPath, 'utf8').split(/\r?\n/)[0];
    assert.equal(firstLine, '#!/usr/bin/env node');

    const chk = runCmd(process.execPath, ['--check', binPath]);
    assert.equal(chk.status, 0, `node --check bin/sp.mjs failed: ${chk.stderr}`);
  });
});

describe('Tier 1 — F16: Hooks, Manifests & Commands', () => {
  it('T1-F16-01 passes live Claude Code strict validator and SessionStart hook contract', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
    const dirRes = runCmd('claude', ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', REPO_ROOT], {
      timeout: 45000,
    });
    assertHostBinarySuccess(dirRes, 'claude directory validate');
    assert.equal(dirRes.status, 0, `claude validate failed: ${dirRes.stdout}\n${dirRes.stderr}`);
    assert.equal(dirRes.json.success, true);
    assert.deepEqual(dirRes.json.manifest?.errors, []);
    assert.deepEqual(dirRes.json.manifest?.warnings, []);
    assert.deepEqual(dirRes.json.directory?.findings, []);

    const pluginRes = runCmd(
      'claude',
      ['plugin', 'validate', '--strict', '--json', path.join(REPO_ROOT, '.claude-plugin', 'plugin.json')],
      { timeout: 45000 }
    );
    assertHostBinarySuccess(pluginRes, 'claude plugin.json validate');
    assert.equal(pluginRes.status, 0);
    assert.equal(pluginRes.json.success, true);

    const claudeHooks = readJson(path.join(REPO_ROOT, 'hooks', 'hooks.json'));
    const cmd = claudeHooks.hooks?.SessionStart?.[0]?.hooks?.[0]?.command || '';
    assert.match(cmd, /\bnode\b/i);
    assert.doesNotMatch(cmd, /\b(bash|python3?|jq|bun)\b/i);

    const hookRes = runHook('hooks/session-start.mjs', { env: { CLAUDE_PLUGIN_ROOT: REPO_ROOT } });
    assert.equal(hookRes.status, 0);
    assert.equal(hookRes.json?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.equal(hookRes.json?.additional_context, undefined);
  });

  it('T1-F16-02 passes Antigravity validator with 0 errors and 0 Antigravity warnings, plus root hooks.json & rules/', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
    const agyRes = runCmd('agy', ['plugin', 'validate', '--json', REPO_ROOT], { timeout: 45000 });
    assertHostBinarySuccess(agyRes, 'agy plugin validate');
    assert.equal(agyRes.status, 0, `agy plugin validate failed: ${agyRes.stdout}\n${agyRes.stderr}`);
    assert.equal(agyRes.json.name, 'stackpowers');
    assert.ok((agyRes.json.components?.hooks ?? 0) >= 1, 'Expected >= 1 hook component');
    assert.ok((agyRes.json.components?.rules ?? 0) >= 1, 'Expected >= 1 rule component');
    assert.ok((agyRes.json.components?.skills ?? 0) >= 1, 'Expected >= 1 skill component');

    const findings = Array.isArray(agyRes.json.findings) ? agyRes.json.findings : [];
    const errors = findings.filter((f) => f.severity === 'error');
    assert.deepEqual(errors, [], `Unexpected agy errors: ${JSON.stringify(errors)}`);

    const agyWarnings = findings.filter(
      (f) => f.severity === 'warning' && normalizePath(f.file) !== 'hooks/hooks.json'
    );
    assert.deepEqual(agyWarnings, [], `Unexpected Antigravity-file warnings: ${JSON.stringify(agyWarnings)}`);

    const rootHooks = readJson(path.join(REPO_ROOT, 'hooks.json'));
    const agyCmd = rootHooks['stackpowers-session-start']?.SessionStart?.[0]?.command || '';
    const scriptMatch = agyCmd.match(/^node\s+-e\s+"([\s\S]+)"$/);
    assert.ok(scriptMatch, `Root hooks.json must invoke node -e "...": ${agyCmd}`);

    const execRes = runCmd(process.execPath, ['-e', scriptMatch[1]], {
      cwd: REPO_ROOT,
      env: { PLUGIN_ROOT: REPO_ROOT },
    });
    assert.equal(execRes.status, 0, `Root hooks.json command failed: ${execRes.stderr}`);
    const msg = execRes.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg.includes('using-stackpowers'), 'Expected root hooks.json to inject using-stackpowers');

    const rulePath = path.join(REPO_ROOT, 'rules', 'stackpowers.md');
    const ruleStat = fs.statSync(rulePath);
    assert.ok(ruleStat.size < 24000, `rules/stackpowers.md exceeds 24000 bytes (${ruleStat.size})`);
    const ruleFm = parseSkillFrontmatter(rulePath);
    assert.equal(ruleFm.frontmatter.trigger, 'always_on');
  });

  it('T1-F16-03 validates Codex manifests (.codex-plugin/plugin.json and .agents/plugins/marketplace.json)', () => {
    const codexPlugin = readJson(path.join(REPO_ROOT, '.codex-plugin', 'plugin.json'));
    assert.equal(codexPlugin.name, 'stackpowers');
    assert.equal(codexPlugin.hooks, './hooks/codex-hooks.json');
    assert.deepEqual(Object.keys(readJson(path.resolve(REPO_ROOT, codexPlugin.hooks)).hooks).sort(), ['PreCompact', 'PreToolUse', 'SessionStart', 'Stop']);
    assert.equal(fs.existsSync(path.resolve(REPO_ROOT, codexPlugin.skills)), true, 'Codex skills path missing');
    assert.equal(
      fs.existsSync(path.resolve(REPO_ROOT, codexPlugin.interface?.logo || '')),
      true,
      'Codex interface.logo missing'
    );
    assert.ok(codexPlugin.interface?.displayName);

    const market = readJson(path.join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json'));
    assert.ok(Array.isArray(market.plugins) && market.plugins.length >= 1);
    const srcUrl = market.plugins[0]?.source?.url;
    assert.ok(srcUrl);
    assert.equal(fs.existsSync(path.resolve(REPO_ROOT, srcUrl)), true, 'Codex marketplace source url missing');
  });

  it('T1-F16-04 validates OpenCode dual V1/V2 ESM plugin exports, dedup, and child-session skip', () => {
    const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
    assert.equal(pkg.main, '.opencode/plugins/stackpowers.js');
    const indexUrl = pathToFileURL(path.join(REPO_ROOT, 'index.js')).href;
    const pluginUrl = pathToFileURL(path.join(REPO_ROOT, '.opencode', 'plugins', 'stackpowers.js')).href;

    const probeScript = `
      import assert from 'node:assert/strict';
      import modDefault, { StackpowersPlugin } from ${JSON.stringify(indexUrl)};
      import { BOOTSTRAP_MARKER, isChildSession } from ${JSON.stringify(pluginUrl)};
      assert.equal(modDefault.id, 'stackpowers');
      assert.equal(typeof modDefault.server, 'function');
      assert.equal(typeof modDefault.setup, 'function');
      const v1 = await StackpowersPlugin({
        client: {
          session: {
            get: async ({ path }) => ({ data: { id: path.id, parentID: path.id === 'child-1' ? 'root-1' : null } })
          }
        }
      });
      const cfg = {};
      await v1.config(cfg);
      assert.ok(cfg.skills.paths.length === 1);
      const outParent = { messages: [{ info: { role: 'user', sessionID: 'root-1' }, parts: [{ type: 'text', text: 'hi' }] }] };
      await v1['experimental.chat.messages.transform']({}, outParent);
      await v1['experimental.chat.messages.transform']({}, outParent);
      assert.equal(outParent.messages[0].parts.length, 2, 'Must inject once and deduplicate');
      const outChild = { messages: [{ info: { role: 'user', sessionID: 'child-1' }, parts: [{ type: 'text', text: 'hi' }] }] };
      await v1['experimental.chat.messages.transform']({}, outChild);
      assert.equal(outChild.messages[0].parts.length, 1, 'Must skip child session');
      const registeredSkills = [];
      const registeredHooks = [];
      await modDefault.setup({
        skill: { transform: async (fn) => fn({ add: (s) => registeredSkills.push(s.id) }) },
        session: {
          get: async ({ sessionID }) => ({ id: sessionID, parentID: null }),
          hook: async (name) => registeredHooks.push(name),
        },
      });
      assert.ok(registeredSkills.includes('using-stackpowers'));
      assert.deepEqual(registeredHooks, ['context', 'compaction', 'generate']);
      assert.equal(await isChildSession(async () => ({ id: 'c', parentID: 'p' }), 'c'), true);
      console.log(JSON.stringify({ ok: true, skills: registeredSkills.length, hooks: registeredHooks, marker: BOOTSTRAP_MARKER.slice(0, 10) }));
    `;
    const res = runCmd(process.execPath, ['--input-type=module', '-e', probeScript]);
    assert.equal(res.status, 0, `OpenCode ESM probe failed: ${res.stderr}`);
    assert.equal(res.json?.ok, true);
  });

  it('T1-F16-05 enforces SKILL.md frontmatter strictly (name & description only) and passes sp validate --strict', () => {
    const skillsDir = path.join(REPO_ROOT, 'skills');
    const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    assert.ok(dirs.length >= 1);

    for (const d of dirs) {
      const skillFile = path.join(skillsDir, d.name, 'SKILL.md');
      assert.equal(fs.existsSync(skillFile), true, `Missing ${skillFile}`);
      const parsed = parseSkillFrontmatter(skillFile);
      assert.equal(parsed.hasFrontmatter, true, `${skillFile} missing frontmatter`);
      assert.deepEqual([...parsed.keys].sort(), ['description', 'name'], `${skillFile} has unsupported frontmatter keys`);
      assert.equal(parsed.frontmatter.name, d.name);
      assert.ok(parsed.frontmatter.description.length > 0);
    }

    const res = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(res, 'T1-F16-05');
    assert.equal(res.status, 0);
    assert.equal(res.json?.valid, true);
  });
});

describe('Tier 1 — F17: Host Adapters & Optional Integrations', () => {
  it('T1-F17-01 adapters/MATRIX.md exists and honestly marks opencode unverified-live and cursor unsupported', () => {
    const matrixPath = path.join(REPO_ROOT, 'adapters', 'MATRIX.md');
    assert.equal(fs.existsSync(matrixPath), true, 'adapters/MATRIX.md must exist');
    const text = fs.readFileSync(matrixPath, 'utf8');

    for (const host of ['claude', 'agy', 'codex', 'opencode', 'cursor']) {
      assert.match(text, new RegExp(host, 'i'), `adapters/MATRIX.md missing host "${host}"`);
    }
    assert.match(text, /opencode[^\n]*unverified-live/i, 'OpenCode must be marked unverified-live');
    assert.match(text, /cursor[^\n]*(?:unsupported|unverified)/i, 'Cursor must be marked unsupported/unverified');
  });

  it('T1-F17-02 per-host adapters cover all 8 mapping dimensions and register in capabilities.json', () => {
    const adaptersDir = path.join(REPO_ROOT, 'adapters');
    assert.equal(fs.existsSync(adaptersDir), true, 'adapters/ directory must exist');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const adapterEntries = reg.capabilities.filter((c) => c.kind === 'adapter');
    assert.ok(adapterEntries.length >= 4, `Expected >= 4 adapter entries in registry, got ${adapterEntries.length}`);

    const combined = listMarkdownFilesRecursive(adaptersDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n')
      .toLowerCase();

    for (const host of ['claude', 'agy', 'codex', 'opencode']) {
      assert.ok(
        adapterEntries.some((a) => a.id.includes(host) || normalizePath(a.path).includes(host)),
        `Missing adapter registry entry for ${host}`
      );
    }

    for (const dim of ['discovery', 'launch', 'model', 'worktree', 'checkpoint', 'verification', 'ci', 'wakeup']) {
      const hasDim = dim === 'ci' ? /\bci\b/.test(combined) : combined.includes(dim);
      assert.ok(hasDim, `adapters/ documentation missing mapping dimension "${dim}"`);
    }
  });

  it('T1-F17-03 documents all 7 optional integrations as optional and authorization-gated without mandatory server', () => {
    const intDir = path.join(REPO_ROOT, 'integrations');
    assert.equal(fs.existsSync(intDir), true, 'integrations/ directory must exist');

    const combined = listMarkdownFilesRecursive(intDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');

    for (const area of [/github|gitlab|forge/i, /playwright|browser/i, /code\s*intelligence|symbol/i, /linear|issue/i, /observability|trace/i, /database/i, /documentation|knowledge/i]) {
      assert.match(combined, area, `integrations/ missing coverage for ${area}`);
    }
    assert.match(combined, /optional/i);
    assert.match(combined, /authoriz/i);
    assert.match(combined, /read-only/i);
  });

  it('T1-F17-04 sp route-preflight --host opencode --json reports honest unverified-live host state', () => {
    const res = runSp(['route-preflight', '--prompt', 'fix bug', '--host', 'opencode', '--json']);
    assertSpExecuted(res, 'T1-F17-04');
    assert.equal(res.status, 0);
    assert.equal(res.json?.host_capabilities?.opencode?.available, false);
    assert.equal(res.json?.host_capabilities?.subagents_via_sp_cli, false);
    assert.equal(res.json?.host_capabilities?.background_wake_daemon, false);

    const payloadText = JSON.stringify(res.json);
    assert.match(
      payloadText,
      /"target_host"\s*:\s*"opencode"|opencode[^\n"]*(?:unverified-live|unavailable)/i,
      'route-preflight must honor --host opencode and explicitly report its unverified-live/unavailable state'
    );
  });

  it('T1-F17-05 sp route-preflight on autonomous-run flags missing background_wake_daemon honestly', () => {
    const res = runSp(['route-preflight', '--prompt', 'run unattended overnight loop', '--host', 'codex', '--json']);
    assertSpExecuted(res, 'T1-F17-05');
    assert.equal(res.status, 0);
    assert.equal(res.json?.route, 'autonomous-run');
    assert.equal(res.json?.clarification_needed, true);
    assert.equal(res.json?.host_capabilities?.background_wake_daemon, false);
    assert.ok(
      res.json?.ambiguity_reasons?.some((r) => /wake|daemon/i.test(r)),
      'Expected ambiguity_reasons to flag missing wake daemon'
    );
  });
});

describe('Tier 1 — F18: Provenance, Licensing & Distribution', () => {
  it('T1-F18-01 LICENSE contains valid MIT License matching package.json and host manifests', () => {
    const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
    assert.match(licenseText, /^MIT License/m);
    assert.match(licenseText, /Permission is hereby granted, free of charge/);
    assert.match(licenseText, /THE SOFTWARE IS PROVIDED "AS IS"/);

    assert.equal(readJson(path.join(REPO_ROOT, 'package.json')).license, 'MIT');
    assert.equal(readJson(path.join(REPO_ROOT, 'plugin.json')).license, 'MIT');
    assert.equal(readJson(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json')).license, 'MIT');
    assert.equal(readJson(path.join(REPO_ROOT, '.codex-plugin', 'plugin.json')).license, 'MIT');
  });

  it('T1-F18-02 UPSTREAM.md documents pinned 40-char SHAs, notices, exclusions, and all 6 matrix decisions', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
    assert.match(text, /obra\/superpowers/);
    assert.match(text, /22f0b463e7a5e579904dd6211a520321035526f7/);
    assert.match(text, /Jesse Vincent/);
    assert.match(text, /cursor\/plugins\/pstack/);
    assert.match(text, /ee0b0d82edfc0b352f78943a4703b7866d0f98e6/);
    for (const sup of [/mattpocock/i, /addyosmani/i, /bmad/i, /spec-kit/i]) {
      assert.match(text, sup);
    }
    for (const dec of ['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']) {
      assert.match(text, new RegExp(`\\b${dec}\\b`));
    }
  });

  it('T1-F18-03 README.md documents using-stackpowers, CLI, OpenCode unverified-live, and resolves all relative links', () => {
    const readmePath = path.join(REPO_ROOT, 'README.md');
    const text = fs.readFileSync(readmePath, 'utf8');
    assert.match(text, /using-stackpowers/);
    assert.match(text, /\/plugin install\s+stackpowers\s+--marketplace\s+[^\s]+/);
    assert.match(text, /bin\/sp\.mjs/);
    assert.match(text, /unverified-live/i);
    assert.match(text, /LICENSE/);
    assert.match(text, /UPSTREAM\.md/);

    const links = extractRelativeMarkdownLinks(text);
    assert.ok(links.length >= 1, 'Expected at least 1 relative markdown link in README.md');
    for (const link of links) {
      const resolved = path.resolve(path.dirname(readmePath), link);
      assert.equal(fs.existsSync(resolved), true, `Broken relative link in README.md: ${link}`);
    }
  });

  it('T1-F18-04 tools/package-release.mjs builds a distributable bundle passing sp validate --strict', (t) => {
    const packagerPath = path.join(REPO_ROOT, 'tools', 'package-release.mjs');
    assert.equal(fs.existsSync(packagerPath), true, 'tools/package-release.mjs must exist');

    const outDir = makeTempDir('sp-e2e-release-', { t });
    const res = runCmd(process.execPath, [packagerPath, '--out', outDir, '--json']);
    assert.equal(res.error, null);
    assert.equal(res.status, 0, `package-release.mjs failed: ${res.stdout}\n${res.stderr}`);
    assert.ok(res.json && typeof res.json === 'object', 'Expected JSON output from package-release.mjs');

    const bundleDir = res.json.bundleDir || res.json.bundle_dir || res.json.stagingDir || outDir;
    assert.equal(fs.existsSync(path.join(bundleDir, 'LICENSE')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'UPSTREAM.md')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'README.md')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'skills')), true);
    assert.equal(fs.existsSync(path.join(bundleDir, 'schemas')), true);

    const valRes = runSp(['validate', '--root', bundleDir, '--strict', '--json']);
    assertSpExecuted(valRes, 'T1-F18-04 validate');
    assert.equal(valRes.status, 0);
    assert.equal(valRes.json?.valid, true);
  });

  it('T1-F18-05 CHANGELOG.md and docs/ exist with valid content and resolved markdown links', () => {
    const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
    const docsDir = path.join(REPO_ROOT, 'docs');
    assert.equal(fs.existsSync(changelogPath), true, 'CHANGELOG.md must exist');
    assert.equal(fs.existsSync(docsDir), true, 'docs/ directory must exist');

    const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
    const changelog = fs.readFileSync(changelogPath, 'utf8').trim();
    assert.ok(changelog.length > 20, 'CHANGELOG.md must be non-empty');
    assert.ok(changelog.includes(pkg.version), `CHANGELOG.md must document version ${pkg.version}`);

    const docFiles = listMarkdownFilesRecursive(docsDir);
    assert.ok(docFiles.length >= 1, 'docs/ must contain >= 1 markdown file');
    for (const mdFile of [changelogPath, ...docFiles]) {
      for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
        assert.equal(
          fs.existsSync(path.resolve(path.dirname(mdFile), link)),
          true,
          `Broken link in ${mdFile}: ${link}`
        );
      }
    }
  });
});
