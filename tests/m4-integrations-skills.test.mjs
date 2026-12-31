import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintSkillTriggers, parseSkillFrontmatter } from '../tools/lib/trigger/probe.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const raw = m[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '');
    if (
      !raw ||
      raw.startsWith('#') ||
      raw.startsWith('http://') ||
      raw.startsWith('https://') ||
      raw.startsWith('mailto:')
    ) {
      continue;
    }
    const withoutHash = raw.split('#')[0];
    if (withoutHash) links.push(withoutHash);
  }
  return links;
}

function resolveHostBinary(name) {
  const candidates = [];
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (name === 'claude' && home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
    }
    if (name === 'agy' && localAppData) {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      );
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function makeTempGitRepo(t, label = 'repo') {
  const runsDir = path.join(REPO_ROOT, '.stackpowers', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(runsDir, `m4-int-skills-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Worker'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Integration Repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('M4 skills (orchestrate-program, finish-work) have strict 2-key frontmatter, E22 trigger-lint cleanliness, and valid links', () => {
  for (const skillName of ['orchestrate-program', 'finish-work']) {
    const skillPath = path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `Missing skill file: ${skillPath}`);

    const text = fs.readFileSync(skillPath, 'utf8');
    const parsed = parseSkillFrontmatter(text);
    assert.equal(parsed.hasFrontmatter, true, `${skillName}: missing YAML frontmatter`);
    assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
    assert.equal(parsed.frontmatter.name, skillName);
    assert.ok(String(parsed.frontmatter.description || '').trim().length > 20);
    assert.ok(parsed.body.trim().length > 80);

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(skillPath), link);
      assert.equal(fs.existsSync(target), true, `${skillName}: broken markdown link "${link}"`);
    }
  }

  const lint = lintSkillTriggers({ rootDir: REPO_ROOT });
  assert.equal(lint.clean, true, `Trigger lint overlaps: ${JSON.stringify(lint.overlaps)}`);
  assert.deepEqual(lint.overlaps, []);
  assert.ok(lint.checkedSkills >= 8);
});

test('M4 playbooks follow conventions, avoid SKILL.md prose duplication and invalid CLI subcommands, and resolve links', () => {
  const entrypointPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md');
  const entrypointSnippet = fs.readFileSync(entrypointPath, 'utf8')
    .split(/\r?\n/)
    .slice(12, 22)
    .join('\n')
    .trim();
  assert.ok(entrypointSnippet.length > 40);

  const m4Playbooks = [
    'ship-pr-stack.md',
    'route-program-orchestration.md',
    'route-pr-finishing.md',
    'route-autonomous-run.md',
  ];

  for (const fileName of m4Playbooks) {
    const pbPath = path.join(REPO_ROOT, 'playbooks', fileName);
    assert.equal(fs.existsSync(pbPath), true, `Missing playbook: playbooks/${fileName}`);
    const text = fs.readFileSync(pbPath, 'utf8');
    assert.ok(text.trim().length > 80, `${fileName}: body too short`);
    assert.equal(
      text.includes(entrypointSnippet),
      false,
      `${fileName}: duplicates lines 13-22 of using-stackpowers/SKILL.md`,
    );
    assert.doesNotMatch(
      text,
      /\bsp\s+integration\s+ship(?!-stack)\b/i,
      `${fileName}: references non-existent "sp integration ship" command`,
    );

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(pbPath), link);
      assert.equal(fs.existsSync(target), true, `${fileName}: broken markdown link "${link}"`);
    }
  }

  const shipStackText = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'ship-pr-stack.md'), 'utf8');
  assert.match(shipStackText, /sp\s+integration|git|authority/i);

  const autonomousText = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'route-autonomous-run.md'), 'utf8');
  assert.match(autonomousText, /background_wake_daemon/i);
  assert.match(autonomousText, /E10/);
  assert.match(autonomousText, /clarification_needed/i);
});

test('Optional integrations docs cover all 7 areas, read-only DB default, literal unavailable telemetry, and valid links', () => {
  const integrationsDir = path.join(REPO_ROOT, 'integrations');
  assert.equal(fs.existsSync(integrationsDir), true, 'Missing integrations/ directory');

  const expectedFiles = [
    'README.md',
    'forge-github-gitlab.md',
    'browser-playwright.md',
    'code-intelligence.md',
    'issue-tracker-linear.md',
    'observability.md',
    'database.md',
    'documentation-knowledge.md',
  ];

  let combined = '';
  for (const fileName of expectedFiles) {
    const filePath = path.join(integrationsDir, fileName);
    assert.equal(fs.existsSync(filePath), true, `Missing integration doc: integrations/${fileName}`);
    const text = fs.readFileSync(filePath, 'utf8');
    assert.ok(text.trim().length > 80, `integrations/${fileName} is unexpectedly short`);
    combined += `\n${text}`;

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(filePath), link);
      assert.equal(fs.existsSync(target), true, `integrations/${fileName}: broken link "${link}"`);
    }
  }

  for (const pattern of [
    /github|gitlab|forge/i,
    /playwright|browser/i,
    /code\s*intelligence|symbol/i,
    /linear|issue/i,
    /observability|trace/i,
    /database/i,
    /documentation|knowledge/i,
    /optional/i,
    /authoriz/i,
    /read-only/i,
  ]) {
    assert.match(combined, pattern, `integrations/*.md combined text missing pattern ${pattern}`);
  }

  const dbText = fs.readFileSync(path.join(integrationsDir, 'database.md'), 'utf8');
  assert.match(dbText, /read-only\s+by\s+default/i);
  assert.match(dbText, /isolated/i);
  assert.match(dbText, /seeded\s+test/i);
  assert.match(dbText, /zero\s+real-user|never\s+run\s+mutations.*production/i);

  const obsText = fs.readFileSync(path.join(integrationsDir, 'observability.md'), 'utf8');
  assert.match(obsText, /"unavailable"/);
  assert.match(obsText, /TELEMETRY_UNAVAILABLE/);
});

test('registry/capabilities.json and UPSTREAM.md register all M4 skills, playbooks, tools, shipping, and integrations', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'capabilities.schema.json'), 'utf8'));
  const itemSchema = schema.properties.capabilities.items;
  const requiredFields = itemSchema.required;
  const validKinds = new Set(itemSchema.properties.kind.enum);
  const validRigors = new Set(itemSchema.properties.rigor_min.enum);
  const validExecutors = new Set(itemSchema.properties.executor.enum);
  const validDecisions = new Set(itemSchema.properties.upstream_decision.enum);

  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(typeof reg.version === 'string' && reg.version.length > 0);
  assert.ok(Array.isArray(reg.capabilities) && reg.capabilities.length >= 123);

  const byId = new Map();
  for (const cap of reg.capabilities) {
    assert.equal(byId.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    byId.set(cap.id, cap);
    for (const field of requiredFields) {
      assert.ok(cap[field] !== undefined && cap[field] !== null && cap[field] !== '', `${cap.id}: missing ${field}`);
    }
    assert.match(cap.id, /^[a-z0-9][a-z0-9._-]*$/);
    assert.equal(validKinds.has(cap.kind), true, `${cap.id}: invalid kind ${cap.kind}`);
    assert.equal(validRigors.has(cap.rigor_min), true, `${cap.id}: invalid rigor_min ${cap.rigor_min}`);
    assert.equal(validExecutors.has(cap.executor), true, `${cap.id}: invalid executor ${cap.executor}`);
    assert.equal(validDecisions.has(cap.upstream_decision), true, `${cap.id}: invalid upstream_decision ${cap.upstream_decision}`);
    assert.ok(Array.isArray(cap.routes) && cap.routes.length >= 1, `${cap.id}: routes must be non-empty`);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, cap.path)), true, `${cap.id}: missing path ${cap.path}`);
  }

  const expectedEntries = [
    ['orchestrate-program', 'skill', 'skills/orchestrate-program/SKILL.md'],
    ['finish-work', 'skill', 'skills/finish-work/SKILL.md'],
    ['ship-pr-stack', 'playbook', 'playbooks/ship-pr-stack.md'],
    ['route-program-orchestration', 'playbook', 'playbooks/route-program-orchestration.md'],
    ['route-pr-finishing', 'playbook', 'playbooks/route-pr-finishing.md'],
    ['route-autonomous-run', 'playbook', 'playbooks/route-autonomous-run.md'],
    ['task-graph', 'tool', 'tools/lib/task-graph.mjs'],
    ['integration-engine', 'tool', 'tools/lib/integration.mjs'],
    ['dispatch', 'reference', 'skills/orchestrate-program/SKILL.md'],
    ['swarm', 'reference', 'skills/orchestrate-program/SKILL.md'],
    ['recover-worker', 'reference', 'skills/orchestrate-program/SKILL.md'],
    ['autonomous-loop', 'reference', 'playbooks/route-autonomous-run.md'],
    ['verification-before-completion', 'reference', 'skills/finish-work/SKILL.md'],
    ['babysit-pr', 'reference', 'playbooks/route-pr-finishing.md'],
    ['ship-pr', 'reference', 'skills/finish-work/SKILL.md'],
    ['ship-stack', 'reference', 'playbooks/ship-pr-stack.md'],
    ['post-merge-audit', 'reference', 'skills/finish-work/SKILL.md'],
    ['integration-forge', 'integration', 'integrations/forge-github-gitlab.md'],
    ['integration-browser', 'integration', 'integrations/browser-playwright.md'],
    ['integration-code-intel', 'integration', 'integrations/code-intelligence.md'],
    ['integration-tracker', 'integration', 'integrations/issue-tracker-linear.md'],
    ['integration-observability', 'integration', 'integrations/observability.md'],
    ['integration-database', 'integration', 'integrations/database.md'],
    ['integration-docs', 'integration', 'integrations/documentation-knowledge.md'],
    ['integrations-overview', 'reference', 'integrations/README.md'],
  ];

  for (const [id, kind, relPath] of expectedEntries) {
    const entry = byId.get(id);
    assert.ok(entry, `Missing M4 capability in registry/capabilities.json: ${id}`);
    assert.equal(entry.kind, kind, `${id}: expected kind=${kind}, got ${entry.kind}`);
    assert.equal(entry.path, relPath, `${id}: expected path=${relPath}, got ${entry.path}`);
  }

  const upstreamPath = path.join(REPO_ROOT, 'UPSTREAM.md');
  const upstream = fs.readFileSync(upstreamPath, 'utf8');
  assert.match(upstream, /###\s+4\.5\s+M4\s+/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
  for (const link of extractRelativeMarkdownLinks(upstream)) {
    const target = path.resolve(path.dirname(upstreamPath), link);
    assert.equal(fs.existsSync(target), true, `UPSTREAM.md: broken link "${link}"`);
  }
});

test('E10 fallback tests: missing wake daemon triggers clarification and missing CI/remote returns BLOCKED exit 2', (t) => {
  const preflight = runSp(['route-preflight', '--prompt', 'run unattended overnight', '--json']);
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(preflight.json?.route, 'autonomous-run');
  assert.equal(preflight.json?.clarification_needed, true);
  assert.equal(preflight.json?.host_capabilities?.background_wake_daemon, false);
  assert.equal(preflight.json?.trigger_lint?.clean, true);

  const repoDir = makeTempGitRepo(t, 'no-remote');
  const checkRes = runSp([
    'integration',
    'check',
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--endpoint',
    'merge-ready',
    '--json',
  ]);
  assert.equal(checkRes.status, 2, checkRes.stdout + checkRes.stderr);
  assert.equal(checkRes.json?.status, 'BLOCKED');
  assert.equal(checkRes.json?.blocked, true);
  assert.equal(checkRes.json?.has_remote, false);
  assert.equal(checkRes.json?.ci_status, 'unavailable');
});

test('Strict sp validate and host validators (claude, agy) pass after M4.2 additions', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
  const spStrict = runSp(['validate', '--strict', '--json']);
  assert.equal(spStrict.status, 0, spStrict.stdout + spStrict.stderr);
  assert.equal(spStrict.json?.valid, true);
  assert.deepEqual(spStrict.json?.errors, []);
  assert.deepEqual(spStrict.json?.warnings, []);
  assert.ok((spStrict.json?.skillsCount ?? 0) >= 8);
  assert.ok((spStrict.json?.capabilitiesCount ?? 0) >= 123);

  const claudeBin = resolveHostBinary('claude');
  const claudeOut = execFileSync(claudeBin, ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', '.'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const claudeJson = JSON.parse(claudeOut);
  assert.equal(claudeJson.success, true);

  const agyBin = resolveHostBinary('agy');
  const useCmd = process.platform === 'win32' && !agyBin.toLowerCase().endsWith('.exe');
  const agyOut = execFileSync(
    useCmd ? 'cmd.exe' : agyBin,
    useCmd
      ? ['/c', agyBin, 'plugin', 'validate', '--json', '.']
      : ['plugin', 'validate', '--json', '.'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const agyJson = JSON.parse(agyOut);
  assert.equal(agyJson.name, 'stackpowers');
});
