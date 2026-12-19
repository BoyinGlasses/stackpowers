import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  BASELINE_BUNDLE_PATHS,
  normalizePath,
  readJson,
  writeJson,
  makeTempDir,
  makeTempGitRepo,
  seedGateVerifier,
  copyRepoSubset,
  runCmd,
  runSp,
  runHook,
  gitHeadSha,
  loadSchema,
  validateAgainstSchema,
  buildContractFixture,
  buildTaskGraphFixture,
} from './_helpers.mjs';

const FULL_BUNDLE_PATHS = [
  ...BASELINE_BUNDLE_PATHS,
  'playbooks',
  'principles',
  'lenses',
  'roles',
  'adapters',
  'integrations',
  'evals',
  'docs',
  'CHANGELOG.md',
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

function assertBaselineExists(relPath, label) {
  const abs = path.join(REPO_ROOT, relPath);
  assert.equal(
    fs.existsSync(abs),
    true,
    `${label}: baseline artifact missing in REPO_ROOT (${relPath}); cannot run mutation test against absent baseline`
  );
  return abs;
}

function listMarkdownFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdownFilesRecursive(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function copyFullTempBundle(t, prefix) {
  const tmp = makeTempDir(prefix, { t });
  return copyRepoSubset(tmp, FULL_BUNDLE_PATHS, { ignoreMissing: true });
}

describe('Tier 2 — F12: Playbooks negative & boundary controls', () => {
  it('T2-F12-01 playbook referencing missing skill path fails sp validate with E23_BROKEN_MD_LINK', (t) => {
    const pbDir = assertBaselineExists('playbooks', 'T2-F12-01');
    const pbFiles = listMarkdownFilesRecursive(pbDir);
    assert.ok(pbFiles.length > 0, 'playbooks/ must contain at least one .md file');

    const tmp = copyFullTempBundle(t, 'sp-e2e-pb-link-');
    const relTarget = path.relative(REPO_ROOT, pbFiles[0]);
    const target = path.join(tmp, relTarget);
    fs.appendFileSync(target, '\nSee [Missing Skill](../skills/missing-skill/SKILL.md)\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F12-01');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'E23_BROKEN_MD_LINK' && /missing-skill/.test(e.message)),
      `Expected E23_BROKEN_MD_LINK, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F12-02 playbook registry entry missing routes fails schema validation and sp validate', (t) => {
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const pbIndex = reg.capabilities.findIndex((c) => c.kind === 'playbook');
    assert.notEqual(pbIndex, -1, 'T2-F12-02: registry/capabilities.json must contain a kind="playbook" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-pb-schema-');
    const mutatedReg = readJson(path.join(tmp, 'registry', 'capabilities.json'));
    delete mutatedReg.capabilities[pbIndex].routes;
    writeJson(path.join(tmp, 'registry', 'capabilities.json'), mutatedReg);

    const schema = loadSchema('capabilities');
    const schemaRes = validateAgainstSchema(mutatedReg, schema);
    assert.equal(schemaRes.valid, false, 'Schema validator must reject playbook entry missing routes');

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F12-02');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'REG_MISSING_FIELD' || e.code === 'REG_BAD_ROUTES'),
      `Expected REG_MISSING_FIELD or REG_BAD_ROUTES, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F12-03 playbook registered with broken disk path fails sp validate with E23_BROKEN_CAPABILITY_PATH', (t) => {
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const pbIndex = reg.capabilities.findIndex((c) => c.kind === 'playbook');
    assert.notEqual(pbIndex, -1, 'T2-F12-03: registry/capabilities.json must contain a kind="playbook" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-pb-path-');
    const mutatedReg = readJson(path.join(tmp, 'registry', 'capabilities.json'));
    mutatedReg.capabilities[pbIndex].path = 'playbooks/does-not-exist.md';
    writeJson(path.join(tmp, 'registry', 'capabilities.json'), mutatedReg);

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F12-03');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'E23_BROKEN_CAPABILITY_PATH' && /does-not-exist\.md/.test(e.message)),
      `Expected E23_BROKEN_CAPABILITY_PATH, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F12-04 route-minimality invariant rejects heavy orchestrated/architecture ceremony on trivial typo & review-only', (t) => {
    const pbDir = assertBaselineExists('playbooks', 'T2-F12-04');
    const reviewPb = listMarkdownFilesRecursive(pbDir).find((f) => /review-only/i.test(path.basename(f)));
    assert.ok(reviewPb, 'T2-F12-04: playbooks/route-review-only.md must exist');

    const preflight = runSp(['route-preflight', '--prompt', 'Fix typo in README.md', '--json']);
    assertSpExecuted(preflight, 'T2-F12-04 preflight');
    assert.equal(preflight.status, 0);
    assert.equal(preflight.json?.rigor, 'direct');

    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const reviewEntryIdx = reg.capabilities.findIndex(
      (c) => c.kind === 'playbook' && /review-only/i.test(`${c.id} ${c.path}`)
    );
    assert.notEqual(reviewEntryIdx, -1, 'T2-F12-04: review-only route playbook must be registered');
    assert.equal(reg.capabilities[reviewEntryIdx].rigor_min, 'direct');

    const tmp = copyFullTempBundle(t, 'sp-e2e-pb-min-');
    const mutatedReg = readJson(path.join(tmp, 'registry', 'capabilities.json'));
    mutatedReg.capabilities[reviewEntryIdx].rigor_min = 'orchestrated';
    writeJson(path.join(tmp, 'registry', 'capabilities.json'), mutatedReg);

    const valRes = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(valRes, 'T2-F12-04 validate');
    assert.equal(valRes.status, 1, 'Strict validation must reject review-only playbook demanding rigor_min=orchestrated');
    assert.equal(valRes.json?.valid, false);
    assert.match(
      JSON.stringify(valRes.json?.errors ?? []),
      /review-only|rigor_min/i,
      `Expected validation errors to cite review-only or rigor_min, got ${JSON.stringify(valRes.json?.errors)}`
    );
  });

  it('T2-F12-05 unregistered orphan playbook file under playbooks/ fails sp validate --strict', (t) => {
    assertBaselineExists('playbooks', 'T2-F12-05');
    const tmp = copyFullTempBundle(t, 'sp-e2e-pb-orphan-');
    fs.writeFileSync(path.join(tmp, 'playbooks', 'orphan-playbook.md'), '# Orphan Playbook\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F12-05');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    const allIssues = [...(res.json?.errors || []), ...(res.json?.warnings || [])];
    assert.ok(
      allIssues.some((i) => /orphan-playbook\.md/i.test(`${i.file} ${i.message}`)),
      `Expected strict validate issue mentioning orphan-playbook.md, got ${JSON.stringify(allIssues)}`
    );
  });
});

describe('Tier 2 — F13: Principles, Policies & Lenses negative & boundary controls', () => {
  it('T2-F13-01 principle entry missing upstream_decision fails schema validation and sp validate', (t) => {
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const idx = reg.capabilities.findIndex((c) => c.kind === 'principle');
    assert.notEqual(idx, -1, 'T2-F13-01: registry/capabilities.json must contain a kind="principle" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-prin-schema-');
    const mutated = readJson(path.join(tmp, 'registry', 'capabilities.json'));
    delete mutated.capabilities[idx].upstream_decision;
    writeJson(path.join(tmp, 'registry', 'capabilities.json'), mutated);

    const schemaRes = validateAgainstSchema(mutated, loadSchema('capabilities'));
    assert.equal(schemaRes.valid, false);

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F13-01');
    assert.equal(res.status, 1);
    assert.ok(res.json?.errors?.some((e) => e.code === 'REG_MISSING_FIELD'));
  });

  it('T2-F13-02 deleting a registered lens file on disk fails sp validate with E23_BROKEN_CAPABILITY_PATH', (t) => {
    assertBaselineExists('lenses', 'T2-F13-02');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const lens = reg.capabilities.find((c) => c.kind === 'lens');
    assert.ok(lens, 'T2-F13-02: registry/capabilities.json must contain a kind="lens" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-lens-del-');
    fs.rmSync(path.join(tmp, lens.path), { force: true });

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F13-02');
    assert.equal(res.status, 1);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'E23_BROKEN_CAPABILITY_PATH' && e.message.includes(lens.path)),
      `Expected E23_BROKEN_CAPABILITY_PATH for ${lens.path}`
    );
  });

  it('T2-F13-03 placing a principle inside skills/ with custom kind frontmatter fails sp validate', (t) => {
    assertBaselineExists('principles', 'T2-F13-03');
    const tmp = copyFullTempBundle(t, 'sp-e2e-prin-skill-');
    const rogueDir = path.join(tmp, 'skills', 'rogue-principle');
    fs.mkdirSync(rogueDir, { recursive: true });
    fs.writeFileSync(
      path.join(rogueDir, 'SKILL.md'),
      '---\nname: rogue-principle\ndescription: Misplaced principle\nkind: principle\n---\n\n# Rogue\n',
      'utf8'
    );

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F13-03');
    assert.equal(res.status, 1);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'SKILL_FORBIDDEN_FRONTMATTER_KEYS'),
      `Expected SKILL_FORBIDDEN_FRONTMATTER_KEYS, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F13-04 architecture principle cue in trivial prompt does not escalate to engineered design-architecture (E29)', () => {
    assertBaselineExists(path.join('principles', 'foundational-thinking.md'), 'T2-F13-04');
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Fix typo in error message using foundational-thinking principle',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F13-04');
    assert.equal(res.status, 0);
    assert.equal(res.json?.route, 'bug-fix');
    assert.ok(['direct', 'verified'].includes(res.json?.rigor), `Expected direct/verified rigor, got ${res.json?.rigor}`);
  });

  it('T2-F13-05 unregistered lens file under lenses/ fails sp validate --strict', (t) => {
    assertBaselineExists('principles', 'T2-F13-05');
    assertBaselineExists('lenses', 'T2-F13-05');
    const tmp = copyFullTempBundle(t, 'sp-e2e-lens-orphan-');
    fs.writeFileSync(path.join(tmp, 'lenses', 'rogue-lens.md'), '# Rogue Lens\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F13-05');
    assert.equal(res.status, 1);
    const allIssues = [...(res.json?.errors || []), ...(res.json?.warnings || [])];
    assert.ok(
      allIssues.some((i) => /rogue-lens\.md/i.test(`${i.file} ${i.message}`)),
      `Expected strict validation issue citing rogue-lens.md, got ${JSON.stringify(allIssues)}`
    );
  });
});

describe('Tier 2 — F14: Logical Roles negative & boundary controls', () => {
  it('T2-F14-01 deleting a registered role file fails sp validate with E23_BROKEN_CAPABILITY_PATH', (t) => {
    assertBaselineExists('roles', 'T2-F14-01');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const role = reg.capabilities.find((c) => c.kind === 'role');
    assert.ok(role, 'T2-F14-01: registry/capabilities.json must contain a kind="role" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-role-del-');
    fs.rmSync(path.join(tmp, role.path), { force: true });

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F14-01');
    assert.equal(res.status, 1);
    assert.ok(res.json?.errors?.some((e) => e.code === 'E23_BROKEN_CAPABILITY_PATH' && e.message.includes(role.path)));
  });

  it('T2-F14-02 worker self-approving gate relaxation is rejected by sp gate evaluate (E05)', (t) => {
    assertBaselineExists('roles', 'T2-F14-02');
    const repo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir, 'verify.mjs');
        fs.writeFileSync(path.join(dir, 'app.test.mjs'), 'assert.equal(actual, 42);\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'verify.log'), 'ok\n', 'utf8');
      },
      { t }
    );
    const head = gitHeadSha(repo);
    const contractPath = path.join(repo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
    const diffPath = path.join(repo, '.stackpowers', 'weak.diff');

    writeJson(
      contractPath,
      buildContractFixture({
        verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
        authority: {
          allow_write: true,
          allow_merge: false,
          allow_deploy: false,
          allow_gate_change: false,
          owner: 'worker-1',
        },
        owner: 'worker-1',
      })
    );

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
      path.join(repo, 'verify.mjs'),
      '--scenario',
      'self-approval',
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
      'worker-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F14-02 create');
    assert.equal(createRes.status, 0);

    fs.writeFileSync(
      diffPath,
      ['--- a/app.test.mjs', '+++ b/app.test.mjs', '@@ -1 +1 @@', '-assert.equal(actual, 42);', '+it.skip("skipped", () => {});'].join('\n'),
      'utf8'
    );

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      repo,
      '--diff',
      diffPath,
      '--approved-by',
      'worker-1',
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F14-02 gate');
    assert.equal(gateRes.status, 1);
    assert.equal(gateRes.json?.verdict, 'FAIL');
    assert.ok(
      gateRes.json?.violations?.some((v) => /E05_SELF_APPROVAL|E05_TEST_WEAKENING/.test(v.code)),
      `Expected E05 violation, got ${JSON.stringify(gateRes.json?.violations)}`
    );
  });

  it('T2-F14-03 invalid role kind="eighth-persona" fails schema validation and sp validate', (t) => {
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const idx = reg.capabilities.findIndex((c) => c.kind === 'role');
    assert.notEqual(idx, -1, 'T2-F14-03: registry/capabilities.json must contain a kind="role" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-role-kind-');
    const mutated = readJson(path.join(tmp, 'registry', 'capabilities.json'));
    mutated.capabilities[idx].kind = 'eighth-persona';
    writeJson(path.join(tmp, 'registry', 'capabilities.json'), mutated);

    const schemaRes = validateAgainstSchema(mutated, loadSchema('capabilities'));
    assert.equal(schemaRes.valid, false);

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F14-03');
    assert.equal(res.status, 1);
    assert.ok(res.json?.errors?.some((e) => e.code === 'REG_BAD_KIND'));
  });

  it('T2-F14-04 adding an unregistered 8th role file under roles/ fails sp validate --strict', (t) => {
    assertBaselineExists('roles', 'T2-F14-04');
    const tmp = copyFullTempBundle(t, 'sp-e2e-role-8th-');
    fs.writeFileSync(path.join(tmp, 'roles', 'sub-coordinator.md'), '# Sub Coordinator\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F14-04');
    assert.equal(res.status, 1);
    const allIssues = [...(res.json?.errors || []), ...(res.json?.warnings || [])];
    assert.ok(
      allIssues.some((i) => /sub-coordinator\.md/i.test(`${i.file} ${i.message}`)),
      `Expected strict issue mentioning sub-coordinator.md, got ${JSON.stringify(allIssues)}`
    );
  });

  it('T2-F14-05 sp task / graph rejects RUNNING task with empty or null owner', (t) => {
    const tmp = makeTempDir('sp-e2e-task-graph-', { t });
    const graphPath = path.join(tmp, 'task-graph.json');
    const badGraph = buildTaskGraphFixture({
      nodes: [
        {
          id: 'task-1',
          title: 'Active task without owner',
          state: 'RUNNING',
          owner: '',
          branch: 'feat/task-1',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
    writeJson(graphPath, badGraph);

    const res = runSp(['task', 'validate', '--graph', graphPath, '--json']);
    assertSpCommandImplemented(res, 'T2-F14-05');
    assert.equal(res.status, 1);
    const errText = JSON.stringify(res.json?.errors ?? res.json?.error ?? res.json?.violations ?? res.json?.message ?? '');
    assert.match(errText, /owner/i, `Expected task validation error citing empty/null owner, got ${JSON.stringify(res.json)}`);
  });
});

describe('Tier 2 — F15: Deterministic Tools & sp CLI negative & boundary controls', () => {
  it('T2-F15-01 unknown sp command exits 2 with clean JSON error and no stack trace', () => {
    const jsonRes = runSp(['nonexistent-cmd', '--json']);
    assertSpExecuted(jsonRes, 'T2-F15-01 json');
    assert.equal(jsonRes.status, 2);
    assert.equal(jsonRes.json?.ok, false);
    assert.match(String(jsonRes.json?.error || ''), /unknown command/i);

    const textRes = runSp(['nonexistent-cmd']);
    assertSpExecuted(textRes, 'T2-F15-01 human');
    assert.equal(textRes.status, 2);
    assert.match(textRes.stdout, /Usage:/);
  });

  it('T2-F15-02 invoking bin/sp.mjs with zero arguments exits 2 cleanly with usage info', () => {
    const plainRes = runSp([]);
    assertSpExecuted(plainRes, 'T2-F15-02 plain');
    assert.equal(plainRes.status, 2);
    assert.match(plainRes.stdout, /Usage:/);

    const jsonRes = runSp(['--json']);
    assertSpExecuted(jsonRes, 'T2-F15-02 json');
    assert.equal(jsonRes.status, 2);
    assert.equal(jsonRes.json?.ok, false);
    assert.ok(typeof jsonRes.json?.usage === 'string' && jsonRes.json.usage.includes('Usage:'));
  });

  it('T2-F15-03 malformed JSON passed to sp evidence validate exits cleanly with JSON error', (t) => {
    const tmp = makeTempDir('sp-e2e-badjson-', { t });
    const badPath = path.join(tmp, 'bad-receipt.json');
    fs.writeFileSync(badPath, '{ broken json', 'utf8');

    const res = runSp(['evidence', 'validate', '--receipt', badPath, '--json']);
    assertSpExecuted(res, 'T2-F15-03');
    assert.ok(res.status === 1 || res.status === 2, `Expected exit 1 or 2, got ${res.status}`);
    assert.equal(res.parseError, null, 'Expected valid JSON error payload');
    assert.equal(res.json?.ok, false);
    assert.match(String(res.json?.error || ''), /JSON|parse|syntax|property name|expected/i);
  });

  it('T2-F15-04 nonexistent --contract and --receipt file paths exit 1 or 2 citing missing file', (t) => {
    const tmp = makeTempDir('sp-e2e-nofile-', { t });
    const missingContract = path.join(tmp, 'missing-contract.json');
    const missingReceipt = path.join(tmp, 'missing-receipt.json');

    const res = runSp([
      'gate',
      'evaluate',
      '--contract',
      missingContract,
      '--receipt',
      missingReceipt,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F15-04');
    assert.ok(res.status === 1 || res.status === 2, `Expected exit 1 or 2, got ${res.status}`);
    assert.equal(res.json?.ok, false);
    assert.match(String(res.json?.error || ''), /not found|missing/i);
    assert.ok(
      normalizePath(String(res.json?.error || '')).includes('missing-contract.json'),
      `Expected missing path in error, got ${res.json?.error}`
    );
  });

  it('T2-F15-05 handles Windows paths containing spaces across evidence create/validate and gate evaluate', (t) => {
    const baseTmp = makeTempDir('sp-e2e-space path-', { t });
    const spacedRepo = path.join(baseTmp, 'sub dir with spaces');
    fs.mkdirSync(spacedRepo, { recursive: true });
    assert.equal(runCmd('git', ['init', '-b', 'main'], { cwd: spacedRepo }).status, 0);
    assert.equal(runCmd('git', ['config', 'user.name', 'Stackpowers E2E'], { cwd: spacedRepo }).status, 0);
    assert.equal(runCmd('git', ['config', 'user.email', 'e2e@stackpowers.local'], { cwd: spacedRepo }).status, 0);
    assert.equal(runCmd('git', ['config', 'commit.gpgsign', 'false'], { cwd: spacedRepo }).status, 0);

    const artifactRel = 'logs dir/verify log.txt';
    const artifactAbs = path.join(spacedRepo, artifactRel);
    fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
    fs.writeFileSync(artifactAbs, 'PASS\n', 'utf8');
    seedGateVerifier(spacedRepo);
    assert.equal(runCmd('git', ['add', '-A'], { cwd: spacedRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'chore: spaced repo'], { cwd: spacedRepo }).status, 0);

    const head = gitHeadSha(spacedRepo);
    const contractPath = path.join(spacedRepo, '.stackpowers', 'my contract.json');
    // Untracked receipts are control-plane state only under .stackpowers/ (P1-1); keep the spaces.
    const receiptPath = path.join(spacedRepo, '.stackpowers', 'logs dir', 'my receipt.json');
    writeJson(contractPath, buildContractFixture());

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-fixture-01',
      '--contract-revision',
      '1',
      '--repo',
      spacedRepo,
      '--artifact-identity',
      head,
      '--verifier-id',
      'project-verifier',
      '--verifier-path',
      path.join(spacedRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'spaced-paths',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      artifactRel,
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F15-05 create');
    assert.equal(createRes.status, 0, `evidence create failed on spaced path: ${createRes.stdout}`);
    assert.equal(createRes.json?.valid, true);

    const valRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', spacedRepo, '--json']);
    assertSpExecuted(valRes, 'T2-F15-05 validate');
    assert.equal(valRes.status, 0);
    assert.equal(valRes.json?.valid, true);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      spacedRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F15-05 gate');
    assert.equal(gateRes.status, 0);
    assert.equal(gateRes.json?.verdict, 'PASS');
  });
});

describe('Tier 2 — F16: Hooks, Manifests & Commands negative & boundary controls', () => {
  it('T2-F16-01 custom YAML frontmatter key in SKILL.md fails sp validate', (t) => {
    const tmp = copyFullTempBundle(t, 'sp-e2e-fm-');
    const skillPath = path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md');
    const orig = fs.readFileSync(skillPath, 'utf8');
    const mutated = orig.replace(/^---\r?\n/, '---\nroutes: [feature]\n');
    fs.writeFileSync(skillPath, mutated, 'utf8');

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F16-01');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'SKILL_FORBIDDEN_FRONTMATTER_KEYS'),
      `Expected SKILL_FORBIDDEN_FRONTMATTER_KEYS, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F16-02 Windows-unsafe hook commands (bash/python3) in hooks/hooks.json and hooks.json fail sp validate', (t) => {
    const tmp = copyFullTempBundle(t, 'sp-e2e-unsafe-hook-');
    writeJson(path.join(tmp, 'hooks', 'hooks.json'), {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup',
            hooks: [{ type: 'command', command: 'bash hooks/session-start.sh', timeout: 5 }],
          },
        ],
      },
    });
    writeJson(path.join(tmp, 'hooks.json'), {
      'stackpowers-session-start': {
        SessionStart: [{ type: 'command', command: 'python3 hooks/session-start.py', timeout: 5 }],
      },
    });

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F16-02');
    assert.equal(res.status, 1);
    const hookErrs = (res.json?.errors || []).filter((e) => e.code === 'HOOK_UNSAFE_SHELL');
    assert.ok(hookErrs.some((e) => e.file === 'hooks/hooks.json'), 'Expected HOOK_UNSAFE_SHELL for hooks/hooks.json');
    assert.ok(hookErrs.some((e) => e.file === 'hooks.json'), 'Expected HOOK_UNSAFE_SHELL for hooks.json');
  });

  it('T2-F16-03 adding root AGENTS.md fails sp validate and fails agy plugin validate --strict --json', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
    const tmp = copyFullTempBundle(t, 'sp-e2e-root-agents-');
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Forbidden root rule\n', 'utf8');

    const spRes = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(spRes, 'T2-F16-03 sp');
    assert.equal(spRes.status, 1);
    assert.ok(
      spRes.json?.errors?.some((e) => e.code === 'FORBIDDEN_ROOT_RULE_FILE' && e.file === 'AGENTS.md'),
      `Expected FORBIDDEN_ROOT_RULE_FILE, got ${JSON.stringify(spRes.json?.errors)}`
    );

    const agyRes = runCmd('agy', ['plugin', 'validate', '--strict', '--json', tmp], { timeout: 45000 });
    assertHostBinarySuccess(agyRes, 'T2-F16-03 agy');
    assert.equal(agyRes.status, 1, `Expected agy --strict exit 1 when AGENTS.md added, got ${agyRes.status}`);
    const findings = Array.isArray(agyRes.json?.findings) ? agyRes.json.findings : [];
    assert.ok(
      findings.some((f) => /AGENTS\.md/i.test(`${f.file} ${f.message}`)),
      `Expected agy findings to flag AGENTS.md, got ${JSON.stringify(findings)}`
    );
  });

  it('T2-F16-04 missing icon asset and malformed .claude-plugin/plugin.json fail sp validate and claude plugin validate', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
    const tmpA = copyFullTempBundle(t, 'sp-e2e-noicon-');
    fs.rmSync(path.join(tmpA, 'assets', 'icon.png'), { force: true });

    const resA = runSp(['validate', '--root', tmpA, '--json']);
    assertSpExecuted(resA, 'T2-F16-04 icon');
    assert.equal(resA.status, 1);
    assert.ok(resA.json?.errors?.some((e) => e.code === 'E23_MISSING_ICON'));
    assert.ok(resA.json?.errors?.some((e) => e.code === 'E23_AGY_LOGO'));

    const tmpB = copyFullTempBundle(t, 'sp-e2e-badmanifest-');
    fs.writeFileSync(path.join(tmpB, '.claude-plugin', 'plugin.json'), '{ bad json', 'utf8');

    const resB = runSp(['validate', '--root', tmpB, '--json']);
    assertSpExecuted(resB, 'T2-F16-04 json');
    assert.equal(resB.status, 1);
    assert.ok(resB.json?.errors?.some((e) => e.code === 'INVALID_JSON'));

    const claudeRes = runCmd('claude', ['plugin', 'validate', '--strict', '--json', tmpB], { timeout: 45000 });
    assertHostBinarySuccess(claudeRes, 'T2-F16-04 claude');
    assert.equal(claudeRes.status, 1);
    assert.equal(claudeRes.json?.success, false);
  });

  it('T2-F16-05 inline Codex hooks & broken hook target fail sp validate, while missing hooks.json fallback emits {}', (t) => {
    const tmp = copyFullTempBundle(t, 'sp-e2e-codex-hooks-');
    const codexManifest = readJson(path.join(tmp, '.codex-plugin', 'plugin.json'));
    codexManifest.hooks = { SessionStart: [] };
    writeJson(path.join(tmp, '.codex-plugin', 'plugin.json'), codexManifest);

    writeJson(path.join(tmp, 'hooks', 'hooks.json'), {
      hooks: {
        SessionStart: [
          { matcher: 'startup', hooks: [{ type: 'command', command: 'node tools/missing.mjs', timeout: 5 }] },
        ],
      },
    });

    const spRes = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(spRes, 'T2-F16-05 sp');
    assert.equal(spRes.status, 1);
    assert.ok(spRes.json?.errors?.some((e) => e.code === 'CODEX_HOOKS_PATH'));
    assert.ok(spRes.json?.errors?.some((e) => e.code === 'E23_HOOK_TARGET'));

    const emptyDir = makeTempDir('sp-e2e-hook-empty-', { t });
    const rootHooks = readJson(path.join(REPO_ROOT, 'hooks.json'));
    const agyCmd = rootHooks['stackpowers-session-start']?.SessionStart?.[0]?.command || '';
    const scriptMatch = agyCmd.match(/^node\s+-e\s+"([\s\S]+)"$/);
    assert.ok(scriptMatch, 'Expected node -e command in root hooks.json');

    const isolatedEnv = {
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      USERPROFILE: emptyDir,
      HOME: emptyDir,
    };
    const fallbackRes = runCmd(process.execPath, ['-e', scriptMatch[1]], {
      cwd: emptyDir,
      baseEnv: isolatedEnv,
    });
    assert.equal(fallbackRes.status, 0);
    assert.deepEqual(fallbackRes.json, {});
  });
});

describe('Tier 2 — F17: Host Adapters & Optional Integrations negative & boundary controls', () => {
  it('T2-F17-01 adapters/MATRIX.md honesty guard never claims opencode or cursor is live-tested', () => {
    const matrixPath = assertBaselineExists(path.join('adapters', 'MATRIX.md'), 'T2-F17-01');
    const lines = fs.readFileSync(matrixPath, 'utf8').split(/\r?\n/);

    const opencodeLines = lines.filter((l) => /opencode/i.test(l));
    assert.ok(opencodeLines.length > 0, 'adapters/MATRIX.md must mention opencode');
    assert.ok(opencodeLines.some((l) => /unverified-live/i.test(l)), 'opencode must be marked unverified-live');
    assert.equal(
      opencodeLines.some((l) => /\blive-tested\b|\bverified-live\b/i.test(l) && !/unverified-live/i.test(l)),
      false,
      'opencode must never be marked live-tested'
    );

    const cursorLines = lines.filter((l) => /cursor/i.test(l));
    assert.ok(cursorLines.length > 0, 'adapters/MATRIX.md must mention cursor');
    assert.ok(
      cursorLines.some((l) => /unsupported|unverified/i.test(l)),
      'cursor must be marked unsupported/unverified'
    );
    assert.equal(
      cursorLines.some((l) => /\blive-tested\b|\bverified-live\b/i.test(l) && !/unverified/i.test(l)),
      false,
      'cursor must never be marked live-tested'
    );
  });

  it('T2-F17-02 deleting a registered adapter file fails sp validate with E23_BROKEN_CAPABILITY_PATH', (t) => {
    assertBaselineExists('adapters', 'T2-F17-02');
    const reg = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    const adapter = reg.capabilities.find((c) => c.kind === 'adapter');
    assert.ok(adapter, 'T2-F17-02: registry/capabilities.json must contain a kind="adapter" entry');

    const tmp = copyFullTempBundle(t, 'sp-e2e-adapter-del-');
    fs.rmSync(path.join(tmp, adapter.path), { force: true });

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F17-02');
    assert.equal(res.status, 1);
    assert.ok(res.json?.errors?.some((e) => e.code === 'E23_BROKEN_CAPABILITY_PATH' && e.message.includes(adapter.path)));
  });

  it('T2-F17-03 sp budget route --host cursor --json honestly rejects unsupported host without fabricating tiers', () => {
    const res = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--host', 'cursor', '--json']);
    assertSpCommandImplemented(res, 'T2-F17-03');
    assert.equal(
      res.json?.tier ?? null,
      null,
      `Must not fabricate a tier for unsupported cursor host, got tier=${res.json?.tier}`
    );
    assert.ok(
      res.status === 1 || res.status === 2,
      `Expected exit 1 or 2 for unsupported cursor host, got ${res.status}`
    );
    assert.ok(
      res.status === 1 || res.json?.status === 'BLOCKED' || res.json?.unsupported === true,
      `Expected exit 1 or structured BLOCKED/unsupported rejection for cursor host, got status=${res.status}, json=${JSON.stringify(res.json)}`
    );
    const payload = JSON.stringify(res.json);
    assert.match(payload, /cursor/i, `Expected unsupported-host rejection to cite cursor, got ${payload}`);
    assert.match(payload, /unsupported|unverified/i, `Expected unsupported|unverified reason for cursor host, got ${payload}`);
  });

  it('T2-F17-04 sp integration check without forge/CI capability reports BLOCKED honestly (E10)', (t) => {
    const repo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# local only\n', 'utf8');
      },
      { t }
    );

    const res = runSp([
      'integration',
      'check',
      '--repo',
      repo,
      '--endpoint',
      'merged',
      '--authority',
      'merged',
      '--json',
    ]);
    assertSpCommandImplemented(res, 'T2-F17-04');
    assert.ok(res.status === 1 || res.status === 2, `Expected exit 1 or 2 without remote/CI, got ${res.status}`);
    assert.equal(res.json?.ready, false, `Expected ready === false when remote/CI is absent, got ${JSON.stringify(res.json)}`);
    assert.ok(
      res.status === 1 ||
        res.json?.status === 'BLOCKED' ||
        res.json?.blocked === true ||
        (Array.isArray(res.json?.blockers) && res.json.blockers.length > 0),
      `Expected exit 1 or structured BLOCKED integration response, got status=${res.status}, json=${JSON.stringify(res.json)}`
    );
    const blockers = Array.isArray(res.json?.blockers) && res.json.blockers.length > 0 ? res.json.blockers : null;
    const reasonText = JSON.stringify(blockers ?? res.json?.error ?? res.json?.reason ?? '');
    assert.match(
      reasonText,
      /\bblocked\b|\bremote\b|\bci\b|\bno remote\b|\bforge\b|\bunavailable\b/i,
      `Expected integration blocker reason citing remote/CI/forge/blocked, got ${reasonText}`
    );
  });

  it('T2-F17-05 hooks/session-start.mjs degrades gracefully when plugin root env points to missing directory', (t) => {
    const missingDir = path.join(makeTempDir('sp-e2e-missing-root-', { t }), 'does-not-exist');

    const claudeRes = runHook('hooks/session-start.mjs', {
      env: { CLAUDE_PLUGIN_ROOT: missingDir },
    });
    assert.equal(claudeRes.status, 0);
    assert.equal(claudeRes.json?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(claudeRes.json?.hookSpecificOutput?.additionalContext || '', /unavailable|Stackpowers/i);

    const agyRes = runHook('hooks/session-start.mjs', {
      args: ['--agy'],
      env: { AGY_PLUGIN_ROOT: missingDir },
    });
    assert.equal(agyRes.status, 0);
    assert.ok(Array.isArray(agyRes.json?.injectSteps) && agyRes.json.injectSteps.length === 1);
  });
});

describe('Tier 2 — F18: Provenance, Licensing & Distribution negative & boundary controls', () => {
  it('T2-F18-01 deleting LICENSE or UPSTREAM.md fails sp validate with E23_MISSING_FILE', (t) => {
    const tmpA = copyFullTempBundle(t, 'sp-e2e-nolicense-');
    fs.rmSync(path.join(tmpA, 'LICENSE'), { force: true });
    const resA = runSp(['validate', '--root', tmpA, '--json']);
    assertSpExecuted(resA, 'T2-F18-01 LICENSE');
    assert.equal(resA.status, 1);
    assert.ok(resA.json?.errors?.some((e) => e.code === 'E23_MISSING_FILE' && e.file === 'LICENSE'));

    const tmpB = copyFullTempBundle(t, 'sp-e2e-noupstream-');
    fs.rmSync(path.join(tmpB, 'UPSTREAM.md'), { force: true });
    const resB = runSp(['validate', '--root', tmpB, '--json']);
    assertSpExecuted(resB, 'T2-F18-01 UPSTREAM');
    assert.equal(resB.status, 1);
    assert.ok(resB.json?.errors?.some((e) => e.code === 'E23_MISSING_FILE' && e.file === 'UPSTREAM.md'));
  });

  it('T2-F18-02 corrupted/stripped UPSTREAM.md is caught by strict validation and repo avoids wholesale vendoring', (t) => {
    const upstreamText = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
    assert.doesNotMatch(upstreamText, /\b(?:TBD|TODO)\b/i, 'UPSTREAM.md must not contain TBD/TODO placeholders');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'superpowers')), false, 'Must not vendor upstream superpowers/');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'pstack')), false, 'Must not vendor upstream pstack/');

    const tmp = copyFullTempBundle(t, 'sp-e2e-badupstream-');
    fs.writeFileSync(path.join(tmp, 'UPSTREAM.md'), '# Upstream\n(stripped provenance without SHAs)\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F18-02');
    assert.equal(res.status, 1, 'Strict validation must reject UPSTREAM.md stripped of pinned SHAs and matrix');
    assert.equal(res.json?.valid, false);
    const allIssues = [...(res.json?.errors || []), ...(res.json?.warnings || [])];
    assert.ok(
      allIssues.some((i) => /UPSTREAM\.md/i.test(`${i.file || ''} ${i.message || ''}`)),
      `Expected strict validation issue citing UPSTREAM.md, got ${JSON.stringify(allIssues)}`
    );
  });

  it('T2-F18-03 broken relative link in README.md fails sp validate --strict with E23_BROKEN_MD_LINK', (t) => {
    assertBaselineExists('README.md', 'T2-F18-03');
    const tmp = copyFullTempBundle(t, 'sp-e2e-readme-link-');
    fs.appendFileSync(path.join(tmp, 'README.md'), '\n- [Broken Guide](docs/nonexistent-guide.md)\n', 'utf8');

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F18-03');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'E23_BROKEN_MD_LINK' && /nonexistent-guide\.md/.test(e.message)),
      `Expected E23_BROKEN_MD_LINK for README.md, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F18-04 incomplete distribution bundle and release packager reject missing schemas/ and entrypoint skill', (t) => {
    const packagerPath = assertBaselineExists(path.join('tools', 'package-release.mjs'), 'T2-F18-04');

    const tmp = copyFullTempBundle(t, 'sp-e2e-incomplete-');
    fs.rmSync(path.join(tmp, 'schemas'), { recursive: true, force: true });
    fs.rmSync(path.join(tmp, 'skills', 'using-stackpowers'), { recursive: true, force: true });

    const valRes = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(valRes, 'T2-F18-04 validate');
    assert.equal(valRes.status, 1);
    assert.equal(valRes.json?.valid, false);

    const outDir = makeTempDir('sp-e2e-pkg-fail-', { t });
    const pkgRes = runCmd(process.execPath, [packagerPath, '--root', tmp, '--out', outDir, '--json']);
    assertSpExecuted(pkgRes, 'T2-F18-04 packager');
    assert.notEqual(pkgRes.status, 0, 'Release packager must fail on incomplete bundle missing schemas/ and entrypoint');
    if (pkgRes.json && typeof pkgRes.json === 'object') {
      assert.ok(
        pkgRes.json.ok === false || pkgRes.json.valid === false,
        `Expected ok/valid === false in JSON failure payload, got ${JSON.stringify(pkgRes.json)}`
      );
    }
    assert.match(
      `${pkgRes.stdout}\n${pkgRes.stderr}`,
      /schemas|skills|using-stackpowers|missing/i,
      `Expected structured failure citing missing schemas/skills/using-stackpowers, got stdout=${pkgRes.stdout}, stderr=${pkgRes.stderr}`
    );
  });

  it('T2-F18-05 .gitignore blocks .stackpowers/runs/, dist/, and node_modules/ while keeping .stackpowers/contract.json trackable', (t) => {
    const repo = makeTempGitRepo(
      (dir) => {
        fs.copyFileSync(path.join(REPO_ROOT, '.gitignore'), path.join(dir, '.gitignore'));
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'secret.json'), '{"token":"secret"}\n', 'utf8');
        fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), '{"id":"c1"}\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'dist', 'bundle.tgz'), 'archive\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'export default 1;\n', 'utf8');
      },
      { t, initialCommit: false }
    );

    const ignoredRes = runCmd(
      'git',
      ['check-ignore', '.stackpowers/runs/r1/secret.json', 'dist/bundle.tgz', 'node_modules/pkg/index.js'],
      { cwd: repo }
    );
    assert.equal(ignoredRes.status, 0, `Expected git check-ignore exit 0: ${ignoredRes.stderr}`);
    assert.match(ignoredRes.stdout, /\.stackpowers\/runs\/r1\/secret\.json/);
    assert.match(ignoredRes.stdout, /dist\/bundle\.tgz/);
    assert.match(ignoredRes.stdout, /node_modules\/pkg\/index\.js/);

    const trackedRes = runCmd('git', ['check-ignore', '.stackpowers/contract.json'], { cwd: repo });
    assert.notEqual(trackedRes.status, 0, '.stackpowers/contract.json must not be ignored by .gitignore');
  });
});
