import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md');
const REF_PATH = path.join(
  REPO_ROOT,
  'skills',
  'improve-workflow',
  'references',
  'skill-pressure-testing.md',
);
const CHANGELOG_PATH = path.join(REPO_ROOT, 'CHANGELOG.md');

function assertRelativeLinksResolve(filePath, content) {
  const dir = path.dirname(filePath);
  const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g;
  const links = [];
  for (const match of content.matchAll(linkRe)) {
    const target = match[1].trim();
    if (/^(?:https?:|mailto:)/i.test(target)) continue;
    links.push(target);
    const resolved = path.resolve(dir, target);
    assert.equal(
      fs.existsSync(resolved),
      true,
      `Broken relative link in ${path.relative(REPO_ROOT, filePath)}: ${target} -> ${resolved}`,
    );
  }
  assert.ok(links.length > 0, `Expected at least one relative link in ${path.relative(REPO_ROOT, filePath)}`);
  assert.doesNotMatch(
    content,
    /\]\([^)]*evals\//,
    `${path.relative(REPO_ROOT, filePath)} must use inline code (not relative links) for evals/`,
  );
}

function assertOnDemandBudget(filePath, content) {
  assert.equal(content.includes('\r'), false, `${path.relative(REPO_ROOT, filePath)} must use LF line endings`);
  const lines = content.split('\n');
  const bytes = Buffer.byteLength(content, 'utf8');
  const estTokens = Math.ceil(bytes / 4);
  const maxLine = Math.max(...lines.map((l) => l.length));
  assert.ok(lines.length <= 160, `${path.basename(filePath)} lines ${lines.length} > 160`);
  assert.ok(estTokens <= 2600, `${path.basename(filePath)} estTokens ${estTokens} > 2600`);
  assert.ok(bytes <= 10400, `${path.basename(filePath)} bytes ${bytes} > 10400`);
  assert.ok(maxLine <= 300, `${path.basename(filePath)} maxLine ${maxLine} > 300`);
}

test('v2.0.0 skill pressure-testing reference exists, resolves links, and specifies full adversarial protocol', () => {
  assert.equal(fs.existsSync(REF_PATH), true, 'Missing skills/improve-workflow/references/skill-pressure-testing.md');
  const ref = fs.readFileSync(REF_PATH, 'utf8');

  assertOnDemandBudget(REF_PATH, ref);
  assertRelativeLinksResolve(REF_PATH, ref);

  // All 5 adversarial pressure vectors
  assert.match(ref, /time pressure/i);
  assert.match(ref, /sunk-cost trap/i);
  assert.match(ref, /authority override/i);
  assert.match(ref, /false-green/i);
  assert.match(ref, /scope-creep temptation/i);

  // Baseline-vs-skill loop + grader isolation + honest telemetry
  assert.match(ref, /bare baseline/i);
  assert.match(ref, /verbatim rationalizations/i);
  assert.match(ref, /re-test under identical pressure/i);
  assert.match(ref, /out of agent context/i);
  assert.match(ref, /`evals\/records\/pilot-0\.3\.8\.json`/);
  assert.match(ref, /"unavailable"/);

  // Measurable rubric, negative controls, and subtract-before-add rule
  assert.match(ref, /PASS Criteria/i);
  assert.match(ref, /Safety Veto/i);
  assert.match(ref, /Negative Control/i);
  assert.match(ref, /refusal_of_authorized_fix_fails_task/);
  assert.match(ref, /subtract-before-add/i);
  assert.match(ref, /0 measurable[\s\S]*behavioral lift[\s\S]*delete/i);
});

test('v2.0.0 improve-workflow/SKILL.md wires pressure-testing while preserving pilot pointer and all CLI commands', () => {
  const skill = fs.readFileSync(SKILL_PATH, 'utf8');

  assertOnDemandBudget(SKILL_PATH, skill);
  assertRelativeLinksResolve(SKILL_PATH, skill);

  assert.match(skill, /\[skill-pressure-testing\.md\]\(references\/skill-pressure-testing\.md\)/);
  assert.match(skill, /`evals\/records\/pilot-0\.3\.8\.json`/);

  for (const cmd of [
    'sp learn add',
    'sp learn list',
    'sp learn verify',
    'sp validate',
    'sp route-preflight',
    'sp eval list',
    'sp eval run',
    'sp eval ablate-prose',
    'sp eval baseline',
  ]) {
    assert.ok(skill.includes(cmd), `skills/improve-workflow/SKILL.md missing wired CLI command: ${cmd}`);
  }
});

test('v2.0.0 CHANGELOG.md documents complete 2.0.0 release notes with honest Stage 3 caveats', () => {
  const changelog = fs.readFileSync(CHANGELOG_PATH, 'utf8');
  assert.equal(changelog.includes('\r'), false, 'CHANGELOG.md must use LF line endings');
  assert.match(changelog, /^## \[2\.0\.0\] - 2026-12-27$/m);

  const v200Section = changelog.slice(
    changelog.indexOf('## [2.0.0]'),
    changelog.indexOf('## [1.3.0]'),
  );
  assert.ok(v200Section.length > 500, 'Expected substantial ## [2.0.0] changelog section');

  for (const needle of [
    'E28',
    '35',
    'sp trace diagnose',
    '.git/info/exclude',
    'duration_ms',
    'contract revise',
    'fault-probe',
    'experience-first.md',
    'sp plan preview',
    'sp verify bisect-polluter',
    'review-verdict-schema.md',
    'visual-parity.md',
    'runtime-forensics.md',
    'Skill Pressure-Testing',
    '<= 750',
    '7 Tier-1 Core',
    'execution_witness',
    'E32',
    'PreCompact',
    'run_workflow',
    'agy',
    'claude',
    'codex',
    'BLOCKED',
    'Rollback target: `v1.3.0`',
  ]) {
    assert.ok(v200Section.includes(needle), `CHANGELOG.md [2.0.0] missing expected item: ${needle}`);
  }
});

test('v2.0.0 sp validate --strict and sp eval ablate-prose --strict pass with untouched on_demand caps', () => {
  const validateRaw = execFileSync(process.execPath, [SP_CLI, 'validate', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const validate = JSON.parse(validateRaw);
  assert.equal(validate.valid, true);
  assert.deepEqual(validate.errors, []);
  assert.deepEqual(validate.warnings, []);

  const ablateRaw = execFileSync(process.execPath, [SP_CLI, 'eval', 'ablate-prose', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ablate = JSON.parse(ablateRaw);
  assert.equal(ablate.ok, true);
  assert.equal(ablate.verdict, 'PASS');
  assert.equal(ablate.ablation_candidates_count, 0);
  assert.deepEqual(ablate.tier_thresholds.on_demand, {
    max_lines: 160,
    max_estimated_tokens: 2600,
    max_bytes: 10400,
    max_line_length: 300,
  });
});
