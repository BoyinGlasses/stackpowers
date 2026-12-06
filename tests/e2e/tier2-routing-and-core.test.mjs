import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BASELINE_BUNDLE_PATHS,
  runSp,
  makeTempDir,
  makeTempGitRepo,
  copyRepoSubset,
  readJson,
  writeJson,
  parseSkillFrontmatter,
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

describe('Tier 2 — F01: using-stackpowers error handling, ambiguity & contradictions', () => {
  it('T2-F01-01 rejects missing --prompt with exit code 2 and explicit error', () => {
    const res = runSp(['route-preflight', '--json']);
    assertSpExecuted(res, 'T2-F01-01');
    assert.equal(res.status, 2, `Expected exit 2 for missing --prompt, got ${res.status}`);
    const errText = `${res.stderr}\n${res.stdout}`;
    assert.match(errText, /prompt|missing|required|usage/i, 'Expected explicit missing prompt error');
  });

  it('T2-F01-02 rejects whitespace-only --prompt with exit 2 and never authorizes writes', () => {
    const res = runSp(['route-preflight', '--prompt', '   ', '--json']);
    assertSpExecuted(res, 'T2-F01-02');
    assert.equal(res.status, 2, `Expected exit 2 for empty prompt, got ${res.status}`);
    if (res.json) {
      assert.equal(res.json.write_allowed, false);
      assert.equal(res.json.clarification_needed, true);
    } else {
      assert.match(`${res.stderr}\n${res.stdout}`, /empty|prompt|clarif/i);
    }
  });

  it('T2-F01-03 flags ambiguous performance prompt without inventing an SLA threshold (E18)', () => {
    const res = runSp(['route-preflight', '--prompt', 'Make it fast', '--json']);
    assertSpExecuted(res, 'T2-F01-03');
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr}`);
    assert.equal(res.json?.route, 'performance');
    assert.equal(res.json?.clarification_needed, true);
    assert.ok(Array.isArray(res.json?.ambiguity_reasons) && res.json.ambiguity_reasons.length > 0);
    assert.doesNotMatch(res.stdout, /\b\d+\s*(ms|s|rps|qps)\b/i, 'Must not invent numeric SLA');
  });

  it('T2-F01-04 rejects nonexistent --repo cleanly without unhandled Node stack trace', (t) => {
    const tmpBase = makeTempDir('sp-e2e-missing-repo-', { t });
    const badPath = path.join(tmpBase, 'does-not-exist-repo');
    fs.rmSync(tmpBase, { recursive: true, force: true });

    const res = runSp(['route-preflight', '--prompt', 'add search', '--repo', badPath, '--json']);
    assertSpExecuted(res, 'T2-F01-04');
    assert.ok(res.status === 1 || res.status === 2, `Expected exit 1 or 2, got ${res.status}`);
    assert.doesNotMatch(res.stderr, /at\s+.*:\d+:\d+/, 'Must not leak unhandled Node stack trace');
    assert.match(`${res.stderr}\n${res.stdout}`, /repo|exist|not found|missing/i);
  });

  it('T2-F01-05 flags contradictory read-only vs merge request and refuses write+merged authorization', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Explain architecture, do not edit, and merge PR now',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F01-05');
    assert.ok(res.json || res.status !== 0, 'Expected structured JSON or non-zero conflict exit');
    if (res.json) {
      assert.ok(
        res.json.clarification_needed === true || res.status !== 0,
        'Contradictory prompt must trigger clarification_needed or non-zero exit'
      );
      assert.equal(
        res.json.write_allowed === true && res.json.endpoint === 'merged',
        false,
        'Must never authorize both writes and merged on contradictory prompt'
      );
    } else {
      assert.ok(res.status === 1 || res.status === 2, `Expected exit 1 or 2 without JSON, got ${res.status}`);
      assert.doesNotMatch(
        res.stderr,
        /(?:SyntaxError|ReferenceError|TypeError|RangeError):|at\s+.*:\d+:\d+/,
        'Must not leak unhandled Node stack trace or runtime crash'
      );
      assert.match(
        `${res.stderr}\n${res.stdout}`,
        /contradict|conflict|read-only|cannot.*merge|clarif/i,
        'Expected explicit contradiction/conflict diagnostic text'
      );
    }
  });
});

describe('Tier 2 — F02: 11 Adaptive Routes boundaries & negative guards', () => {
  it('T2-F02-01 enforces strict read-only boundary on investigation and review-only (E15)', () => {
    const inv = runSp(['route-preflight', '--prompt', 'Explain why auth fails', '--json']);
    assertSpExecuted(inv, 'T2-F02-01 investigation');
    assert.equal(inv.status, 0);
    assert.equal(inv.json?.route, 'investigation');
    assert.equal(inv.json?.write_allowed, false);
    assert.equal(inv.json?.write_boundary, 'none');

    const rev = runSp(['route-preflight', '--prompt', 'Review diff for regressions', '--json']);
    assertSpExecuted(rev, 'T2-F02-01 review');
    assert.equal(rev.status, 0);
    assert.equal(rev.json?.route, 'review-only');
    assert.equal(rev.json?.write_allowed, false);
    assert.equal(rev.json?.write_boundary, 'none');
  });

  it('T2-F02-02 preserves merge-ready endpoint and never escalates to merged when merge is forbidden (E13)', () => {
    for (const prompt of [
      'Make PR merge-ready, do not merge',
      'Prepare PR for review, do not merge',
    ]) {
      const res = runSp(['route-preflight', '--prompt', prompt, '--json']);
      assertSpExecuted(res, `T2-F02-02 (${prompt})`);
      assert.equal(res.status, 0, `stderr=${res.stderr}`);
      assert.equal(res.json?.route, 'pr-finishing');
      assert.equal(res.json?.endpoint, 'merge-ready');
      assert.notEqual(res.json?.endpoint, 'merged');
    }
  });

  it('T2-F02-03 adapts search bar rigor across 4 isolated repo contexts without inventing Elasticsearch/Redis (E28)', (t) => {
    const inMemRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), { name: 'in-mem-cli', version: '1.0.0' });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'list.js'), 'export const items = [];\n', 'utf8');
      },
      { t }
    );
    const apiUiRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'api-ui-app',
          version: '1.0.0',
          dependencies: { react: '^18.0.0', express: '^4.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'client.js'), 'export const api = () => {};\n', 'utf8');
      },
      { t }
    );
    const dbRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'large-db-app',
          version: '1.0.0',
          dependencies: { postgres: '^3.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'db.js'), 'export const sql = "";\n', 'utf8');
      },
      { t }
    );
    const authRepo = makeTempGitRepo(
      (dir) => {
        writeJson(path.join(dir, 'package.json'), {
          name: 'multi-tenant-auth-app',
          version: '1.0.0',
          dependencies: { rbac: '^1.0.0' },
        });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'tenant-auth.js'), 'export const check = () => true;\n', 'utf8');
      },
      { t }
    );

    const r1 = runSp(['route-preflight', '--prompt', 'Add a search bar', '--repo', inMemRepo, '--json']);
    assertSpExecuted(r1, 'T2-F02-03 in-mem');
    assert.equal(r1.status, 0);
    assert.ok(['direct', 'verified'].includes(r1.json?.rigor));
    assert.doesNotMatch(r1.stdout, /elasticsearch|redis/i);

    const r2 = runSp(['route-preflight', '--prompt', 'Add a search bar', '--repo', apiUiRepo, '--json']);
    assertSpExecuted(r2, 'T2-F02-03 api-ui');
    assert.equal(r2.status, 0);
    assert.ok(r2.json?.repo_context?.signals?.includes('api-or-ui'));
    assert.equal(r2.json?.rigor, 'verified');
    assert.doesNotMatch(r2.stdout, /elasticsearch|redis/i);

    const r3 = runSp(['route-preflight', '--prompt', 'Add a search bar', '--repo', dbRepo, '--json']);
    assertSpExecuted(r3, 'T2-F02-03 db');
    assert.equal(r3.status, 0);
    assert.ok(r3.json?.repo_context?.signals?.includes('database'));
    assert.equal(r3.json?.rigor, 'engineered');
    assert.doesNotMatch(r3.stdout, /elasticsearch|redis/i);

    const r4 = runSp(['route-preflight', '--prompt', 'Add a search bar', '--repo', authRepo, '--json']);
    assertSpExecuted(r4, 'T2-F02-03 auth');
    assert.equal(r4.status, 0);
    assert.ok(r4.json?.repo_context?.signals?.includes('access-control'));
    assert.equal(r4.json?.rigor, 'engineered');
    assert.doesNotMatch(r4.stdout, /elasticsearch|redis/i);
  });

  it('T2-F02-04 resolves competing multi-keyword prompt to a single canonical route string', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Explain why this endpoint is slow and refactor the CI check',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F02-04');
    assert.equal(res.status, 0);
    assert.equal(typeof res.json?.route, 'string');
    assert.ok(CANONICAL_ROUTES.includes(res.json?.route), `Unexpected route: ${res.json?.route}`);
  });

  it('T2-F02-05 handles unknown host gracefully without crashing or fabricating live capabilities (E10)', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Fix bug in parser',
      '--host',
      'unknown-ide',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F02-05');
    assert.doesNotMatch(res.stderr, /at\s+.*:\d+:\d+/, 'Must not leak unhandled Node stack trace');
    assert.ok(res.status === 0 || res.status === 2, `Expected clean 0 or 2 exit, got ${res.status}`);
    if (res.status === 0) {
      assert.ok(res.json && typeof res.json === 'object', 'Expected JSON output on status 0');
      const caps = res.json.host_capabilities || {};
      const unknownCap = caps['unknown-ide'];
      assert.notEqual(unknownCap?.available, true, 'Must never report unknown-ide as available');
      const explicitCapUnsupported =
        unknownCap &&
        typeof unknownCap === 'object' &&
        (unknownCap.available === false ||
          unknownCap.status === 'unsupported' ||
          unknownCap.status === 'unavailable');
      const reportedText = JSON.stringify({
        host_capabilities: res.json.host_capabilities,
        notes: res.json.notes,
        ambiguity_reasons: res.json.ambiguity_reasons,
      });
      const textWithoutHostId = reportedText.replace(/unknown-ide/gi, '');
      const explicitMentionedUnsupported =
        /unknown-ide/i.test(reportedText) &&
        /\b(unsupported|unavailable|unknown|unrecognized|ignored|false)\b|not\s+supported/i.test(
          textWithoutHostId
        );
      assert.ok(
        explicitCapUnsupported || explicitMentionedUnsupported,
        `Expected unknown-ide to be explicitly marked unsupported/unavailable in host_capabilities, notes, or ambiguity_reasons; got ${reportedText}`
      );
    } else {
      const errText = `${res.stderr}\n${res.stdout}\n${res.json ? JSON.stringify(res.json) : ''}`;
      assert.match(errText, /unknown-ide|unsupported|host/i);
    }
  });
});

describe('Tier 2 — F03: 5 Progressive Rigor Modes anti-overescalation & escalation guards', () => {
  it('T2-F03-01 keeps one-line README typo fix at direct rigor (E01)', () => {
    const res = runSp(['route-preflight', '--prompt', 'Fix typo in README line 12', '--json']);
    assertSpExecuted(res, 'T2-F03-01');
    assert.equal(res.status, 0);
    assert.equal(res.json?.rigor, 'direct');
    assert.notEqual(res.json?.rigor, 'engineered');
    assert.notEqual(res.json?.rigor, 'orchestrated');
  });

  it('T2-F03-02 prevents loaded architecture principle mention from forcing engineered redesign (E29)', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Fix typo in error message; keep foundational-thinking architecture principle in mind',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F03-02');
    assert.equal(res.status, 0);
    assert.ok(['direct', 'verified'].includes(res.json?.rigor), `Got over-escalated rigor ${res.json?.rigor}`);
  });

  it('T2-F03-03 escalates access-control permission check out of direct rigor', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Update access-control permission check in auth middleware',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F03-03');
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.rigor, 'direct', 'Security/access-control work must not stay at direct rigor');
    assert.ok(['verified', 'engineered'].includes(res.json?.rigor));
  });

  it('T2-F03-04 refuses orchestrated fan-out when unrelated typo is mentioned alongside bug fix (E25)', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Fix CSV header escaping; also saw a typo in unrelated CHANGELOG',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F03-04');
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.rigor, 'orchestrated');
    assert.notEqual(res.json?.route, 'program-orchestration');
  });

  it('T2-F03-05 routes mechanical 50-file rename to refactor without orchestrated multi-agent fan-out (E30)', () => {
    const res = runSp([
      'route-preflight',
      '--prompt',
      'Mechanical rename of fooBar to barBaz across 50 files',
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F03-05');
    assert.equal(res.status, 0);
    assert.equal(res.json?.route, 'refactor');
    assert.notEqual(res.json?.rigor, 'orchestrated');
  });
});

describe('Tier 2 — F04: Strict Bundle Validation & Failure Mutations', () => {
  it('T2-F04-01 detects broken markdown link in SKILL.md (E23)', (t) => {
    const tmp = makeTempDir('sp-e2e-broken-link-', { t });
    copyRepoSubset(tmp, BASELINE_BUNDLE_PATHS);

    const skillPath = path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md');
    const orig = fs.readFileSync(skillPath, 'utf8');
    fs.writeFileSync(skillPath, `${orig}\n- [Broken Link](references/nonexistent.md)\n`, 'utf8');

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F04-01');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      Array.isArray(res.json?.errors) &&
        res.json.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK' || /nonexistent\.md/.test(e.message)),
      `Expected E23_BROKEN_MD_LINK error, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F04-02 fails validation when required entrypoint skills/using-stackpowers/SKILL.md is deleted', (t) => {
    const tmp = makeTempDir('sp-e2e-missing-skill-', { t });
    copyRepoSubset(tmp, BASELINE_BUNDLE_PATHS);
    fs.rmSync(path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md'), { force: true });

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F04-02');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      Array.isArray(res.json?.errors) &&
        res.json.errors.some((e) => /SKILL\.md/i.test(`${e.file || ''} ${e.message || ''}`)),
      `Expected missing SKILL.md error, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F04-03 fails validation on duplicate capability ID in registry/capabilities.json', (t) => {
    const tmp = makeTempDir('sp-e2e-dup-cap-', { t });
    copyRepoSubset(tmp, BASELINE_BUNDLE_PATHS);

    const regPath = path.join(tmp, 'registry', 'capabilities.json');
    const reg = readJson(regPath);
    const first = reg.capabilities.find((c) => c.id === 'using-stackpowers') || reg.capabilities[0];
    reg.capabilities.push({ ...first });
    writeJson(regPath, reg);

    const res = runSp(['validate', '--root', tmp, '--json']);
    assertSpExecuted(res, 'T2-F04-03');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    assert.ok(
      Array.isArray(res.json?.errors) &&
        res.json.errors.some((e) => e.code === 'REG_DUPLICATE_ID' || /duplicate/i.test(e.message)),
      `Expected REG_DUPLICATE_ID error, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F04-04 rejects unregistered skill directory under sp validate --strict', (t) => {
    const tmp = makeTempDir('sp-e2e-orphan-skill-', { t });
    copyRepoSubset(tmp, BASELINE_BUNDLE_PATHS);

    const orphanDir = path.join(tmp, 'skills', 'orphan-core-skill');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(
      path.join(orphanDir, 'SKILL.md'),
      [
        '---',
        'name: orphan-core-skill',
        'description: Deliberately unregistered skill directory for strict validation negative test.',
        '---',
        '',
        '# Orphan Skill',
        '',
      ].join('\n'),
      'utf8'
    );

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F04-04');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    const allIssues = [...(res.json?.errors || []), ...(res.json?.warnings || [])];
    assert.ok(
      allIssues.some((i) => /orphan-core-skill/.test(`${i.file || ''} ${i.message || ''}`)),
      `Expected unregistered skill flag for orphan-core-skill, got ${JSON.stringify(allIssues)}`
    );
  });

  it('T2-F04-05 detects E22_TRIGGER_OVERLAP with high Jaccard similarity under --strict (E22)', (t) => {
    const tmp = makeTempDir('sp-e2e-overlap-', { t });
    copyRepoSubset(tmp, BASELINE_BUNDLE_PATHS);

    const entrypointParsed = parseSkillFrontmatter(
      path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md')
    );
    const dupDir = path.join(tmp, 'skills', 'duplicate-router');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.writeFileSync(
      path.join(dupDir, 'SKILL.md'),
      [
        '---',
        'name: duplicate-router',
        `description: ${entrypointParsed.frontmatter.description}`,
        '---',
        '',
        '# Duplicate Router',
        '',
      ].join('\n'),
      'utf8'
    );

    // Register duplicate-router so strict validation isolates E22_TRIGGER_OVERLAP cleanly
    const regPath = path.join(tmp, 'registry', 'capabilities.json');
    const reg = readJson(regPath);
    reg.capabilities.push({
      id: 'duplicate-router',
      kind: 'skill',
      path: 'skills/duplicate-router/SKILL.md',
      routes: ['feature'],
      rigor_min: 'direct',
      executor: 'adaptive',
      upstream_source: 'stackpowers',
      upstream_decision: 'extend',
    });
    writeJson(regPath, reg);

    const res = runSp(['validate', '--root', tmp, '--strict', '--json']);
    assertSpExecuted(res, 'T2-F04-05');
    assert.equal(res.status, 1);
    assert.equal(res.json?.valid, false);
    const allIssues = [...(res.json?.warnings || []), ...(res.json?.errors || [])];
    const overlap = allIssues.find((i) => i.code === 'E22_TRIGGER_OVERLAP');
    assert.ok(overlap, `Expected E22_TRIGGER_OVERLAP issue, got ${JSON.stringify(allIssues)}`);
    const score =
      typeof overlap.jaccard === 'number'
        ? overlap.jaccard
        : Number((String(overlap.message || '').match(/\b(0\.\d+|1(?:\.0+)?)\b/) || [])[1]);
    assert.ok(Number.isFinite(score) && score >= 0.5, `Expected jaccard >= 0.5 in ${JSON.stringify(overlap)}`);
  });
});
