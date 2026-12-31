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

const IMPROVEMENT_CAPABILITIES = [
  'correct',
  'automate',
  'write-skill',
  'evaluate-skill',
  'evaluate-agents',
  'optimize-workflow',
  'reflect',
  'hillclimb',
];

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

function listMarkdownFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

function extractMarkdownLinksWithAnchors(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const rawInner = m[1].trim();
    const angleMatch = rawInner.match(/^<([^>]+)>/);
    const raw = angleMatch ? angleMatch[1].trim() : rawInner.split(/\s+/)[0];
    if (!raw || /^(https?:|mailto:)/i.test(raw)) continue;
    const hashIdx = raw.indexOf('#');
    if (hashIdx === 0) {
      links.push({ filePart: '', anchor: raw.slice(1) });
    } else if (hashIdx > 0) {
      links.push({ filePart: raw.slice(0, hashIdx), anchor: raw.slice(hashIdx + 1) });
    } else {
      links.push({ filePart: raw, anchor: '' });
    }
  }
  return links;
}

function extractHeadingSlugs(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (!m) continue;
    const base = m[1]
      .trim()
      .toLowerCase()
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-');
    if (!base) continue;
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

test('skills/improve-workflow/SKILL.md has 2-key frontmatter, all 8 improvement capabilities, valid links, and E22 clean triggers', () => {
  const skillPath = path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true, 'Missing skills/improve-workflow/SKILL.md');

  const text = fs.readFileSync(skillPath, 'utf8');
  const parsed = parseSkillFrontmatter(text);
  assert.equal(parsed.hasFrontmatter, true, 'Missing YAML frontmatter');
  assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
  assert.equal(parsed.frontmatter.name, 'improve-workflow');
  assert.ok(parsed.frontmatter.description.trim().length > 20);
  assert.ok(parsed.body.trim().length > 100);

  for (const cap of IMPROVEMENT_CAPABILITIES) {
    assert.equal(
      text.includes(cap),
      true,
      `skills/improve-workflow/SKILL.md must document improvement capability "${cap}"`,
    );
  }

  for (const { filePart } of extractMarkdownLinksWithAnchors(text)) {
    if (!filePart) continue;
    const target = path.resolve(path.dirname(skillPath), filePart);
    assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in SKILL.md: ${filePart}`);
    assert.equal(fs.existsSync(target), true, `Broken link in improve-workflow/SKILL.md: ${filePart}`);
  }

  const lint = lintSkillTriggers({ rootDir: REPO_ROOT });
  assert.equal(lint.checkedSkills, 9);
  assert.deepEqual(lint.overlaps, []);
  assert.equal(lint.clean, true);
});

test('sp route-preflight classifies workflow-eval prompts cleanly', () => {
  const res = runSp(['route-preflight', '--prompt', 'evaluate skill and hillclimb workflow', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json?.route, 'workflow-eval');
  assert.equal(res.json?.rigor, 'engineered');
  assert.equal(res.json?.write_boundary, 'eval-artifacts-only');
  assert.equal(res.json?.endpoint, 'accepted');
  assert.equal(res.json?.trigger_lint?.clean, true);
});

test('M5 playbooks (evaluate-workflow.md, routes.md) exist, avoid prose duplication, and resolve all links', () => {
  const entrypointPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md');
  const entrypointSnippet = fs.readFileSync(entrypointPath, 'utf8')
    .split(/\r?\n/)
    .slice(12, 22)
    .join('\n')
    .trim();
  assert.ok(entrypointSnippet.length > 40);

  for (const fileName of ['evaluate-workflow.md', 'routes.md']) {
    const pbPath = path.join(REPO_ROOT, 'playbooks', fileName);
    assert.equal(fs.existsSync(pbPath), true, `Missing playbooks/${fileName}`);
    const text = fs.readFileSync(pbPath, 'utf8');
    assert.ok(text.trim().length > 80, `playbooks/${fileName} too short`);
    assert.equal(
      text.includes(entrypointSnippet),
      false,
      `playbooks/${fileName} duplicates lines 13-22 of using-stackpowers/SKILL.md`,
    );
    if (fileName === 'evaluate-workflow.md') {
      assert.match(text, /sp\s+eval/i);
    } else {
      assert.match(text, /workflow-eval/i);
    }

    for (const { filePart } of extractMarkdownLinksWithAnchors(text)) {
      if (!filePart) continue;
      const target = path.resolve(path.dirname(pbPath), filePart);
      assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in ${fileName}: ${filePart}`);
      assert.equal(fs.existsSync(target), true, `Broken link in playbooks/${fileName}: ${filePart}`);
    }
  }
});

test('E23: published counts and CLI rows match the catalog and built-in help', () => {
  const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  const readme = read('README.md');
  const architecture = read('docs/architecture.md');
  const cli = read('docs/cli-reference.md');
  const registry = JSON.parse(read('registry/capabilities.json'));
  const catalogTools = new Set(registry.capabilities.filter((entry) => entry.kind === 'tool').map((entry) => entry.path));
  const shippedTools = ['bin', 'tools', 'tools/lib'].flatMap((dir) =>
    fs.readdirSync(path.join(REPO_ROOT, dir)).filter((name) => name.endsWith('.mjs')).map((name) => dir + '/' + name));
  assert.deepEqual(shippedTools.filter((file) => !catalogTools.has(file)), [], 'Unregistered tool modules');
  const playbooks = listMarkdownFilesRecursive(path.join(REPO_ROOT, 'playbooks')).length;
  const groups = new Set([...execFileSync(process.execPath, [SP_CLI, '--help'], { encoding: 'utf8' }).matchAll(/^  ([a-z-]+)\b/gm)].map((m) => m[1]));
  const documented = [...cli.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  assert.ok(groups.size > 0);
  assert.deepEqual(documented.sort(), [...groups].sort());
  assert.ok(cli.includes('Command Groups (' + groups.size + ')'));
  assert.ok(readme.includes(groups.size + ' command groups'));
  assert.ok(readme.includes(registry.capabilities.length + ' entries in'));
  for (const page of [readme, architecture]) assert.ok(page.includes(playbooks + ' playbooks'));
});

test('docs/*.md and CHANGELOG.md cover the package version with zero broken relative links or anchors', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
  assert.equal(fs.existsSync(changelogPath), true, 'Missing CHANGELOG.md');
  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  assert.equal(changelogText.includes(pkg.version), true, `CHANGELOG.md missing version ${pkg.version}`);

  const docsDir = path.join(REPO_ROOT, 'docs');
  assert.equal(fs.existsSync(docsDir), true, 'Missing docs/ directory');
  const docFiles = listMarkdownFilesRecursive(docsDir);
  assert.ok(docFiles.length >= 1, 'Expected at least 1 markdown file in docs/');

  for (const mdFile of [changelogPath, ...docFiles]) {
    const text = fs.readFileSync(mdFile, 'utf8');
    for (const { filePart, anchor } of extractMarkdownLinksWithAnchors(text)) {
      const target = filePart ? path.resolve(path.dirname(mdFile), filePart) : mdFile;
      assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${filePart}`);
      assert.equal(fs.existsSync(target), true, `Broken link in ${mdFile}: ${filePart}`);
      if (anchor && target.endsWith('.md')) {
        const slugs = extractHeadingSlugs(fs.readFileSync(target, 'utf8'));
        assert.equal(slugs.has(anchor.toLowerCase()), true, `Broken #anchor "${anchor}" in ${mdFile} -> ${target}`);
      }
    }
  }
});

test('registry/capabilities.json and UPSTREAM.md register all M5 capabilities cleanly against canonical catalog rules', () => {
  const requiredFields = ['id', 'kind', 'path', 'routes', 'rigor_min', 'executor', 'upstream_source', 'upstream_decision'];
  const validKinds = new Set([
    'meta',
    'skill',
    'playbook',
    'principle',
    'lens',
    'role',
    'reference',
    'tool',
    'hook',
    'adapter',
    'integration',
  ]);
  const validRigors = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
  const validExecutors = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
  const validDecisions = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);

  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(typeof reg.version === 'string' && reg.version.length > 0);
  assert.ok(Array.isArray(reg.capabilities) && reg.capabilities.length >= 137);

  const byId = new Map();
  let roleCount = 0;
  for (const cap of reg.capabilities) {
    assert.equal(byId.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    byId.set(cap.id, cap);
    if (cap.kind === 'role') roleCount++;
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
  assert.ok(roleCount <= 7, `roleCount exceeded 7: ${roleCount}`);

  const expectedM5 = [
    ['improve-workflow', 'skill', 'skills/improve-workflow/SKILL.md'],
    ...IMPROVEMENT_CAPABILITIES.map((id) => [id, 'reference', 'skills/improve-workflow/SKILL.md']),
    ['evaluate-workflow', 'playbook', 'playbooks/evaluate-workflow.md'],
    ['route-workflow-eval', 'playbook', 'playbooks/routes.md'],
    ['eval-runner', 'tool', 'tools/lib/eval-runner.mjs'],
    ['package-release', 'tool', 'tools/package-release.mjs'],
    ['archive-release', 'tool', 'tools/archive-release.mjs'],
  ];

  for (const [id, kind, relPath] of expectedM5) {
    const entry = byId.get(id);
    assert.ok(entry, `Missing M5 capability in registry/capabilities.json: ${id}`);
    assert.equal(entry.kind, kind, `${id}: expected kind=${kind}, got ${entry.kind}`);
    assert.equal(entry.path, relPath, `${id}: expected path=${relPath}, got ${entry.path}`);
    assert.equal(entry.routes.includes('workflow-eval'), true, `${id}: must include workflow-eval route`);
  }

  const upstreamPath = path.join(REPO_ROOT, 'UPSTREAM.md');
  const upstream = fs.readFileSync(upstreamPath, 'utf8');
  assert.equal(/(?:[a-z]:[\\/]Users[\\/]|\/(?:home|Users)\/)[^\\/\s]+[\\/]/i.test(upstream), false,
    'Bundled provenance must not expose a contributor home directory');
  assert.match(upstream, /###\s+4\.6\s+M5\s+/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
  for (const { filePart } of extractMarkdownLinksWithAnchors(upstream)) {
    if (!filePart) continue;
    const target = path.resolve(path.dirname(upstreamPath), filePart);
    assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in UPSTREAM.md: ${filePart}`);
    assert.equal(fs.existsSync(target), true, `Broken link in UPSTREAM.md: ${filePart}`);
  }
});

test('sp validate --strict --json passes with zero errors, zero warnings, 9 skills, and >= 137 capabilities', () => {
  const res = runSp(['validate', '--strict', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json?.valid, true);
  assert.deepEqual(res.json?.errors, []);
  assert.deepEqual(res.json?.warnings, []);
  assert.equal(res.json?.skillsCount, 9);
  assert.ok((res.json?.capabilitiesCount ?? 0) >= 137);
});
