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

function makeTempBundleCopy(label) {
  const runsDir = path.join(REPO_ROOT, '.stackpowers', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(runsDir, `m3-adapters-${label}-`));
  const copyItems = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'package.json',
    'plugin.json',
    'hooks.json',
    'index.js',
    'assets',
    'rules',
    '.claude-plugin',
    'hooks',
    '.codex-plugin',
    '.agents',
    '.opencode',
    'skills',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of copyItems) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(tmpDir, item), { recursive: true });
  }
  return tmpDir;
}

test('M3.2 playbooks exist, resolve all links, and do not duplicate using-stackpowers SKILL.md prose', () => {
  const entrypoint = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'), 'utf8');
  const entrypointSnippet = entrypoint.split(/\r?\n/).slice(12, 22).join('\n').trim();
  assert.ok(entrypointSnippet.length > 40);

  const requiredPlaybooks = [
    { file: 'checkpoint-resume.md', pattern: /sp\s+checkpoint|checkpoint/i },
    { file: 'model-routing.md', pattern: /sp\s+budget/i },
    { file: 'execution-routing.md', pattern: /sp\s+route-preflight/i },
  ];

  for (const item of requiredPlaybooks) {
    const abs = path.join(REPO_ROOT, 'playbooks', item.file);
    assert.equal(fs.existsSync(abs), true, `Missing playbooks/${item.file}`);
    const text = fs.readFileSync(abs, 'utf8');
    assert.ok(text.trim().length > 200, `Playbook ${item.file} unexpectedly short`);
    assert.match(text, item.pattern);
    assert.match(text, /when|if|condition|step/i);
    assert.equal(text.includes(entrypointSnippet), false, `Playbook ${item.file} duplicates SKILL.md prose`);
  }

  for (const mdFile of listMarkdownFilesRecursive(path.join(REPO_ROOT, 'playbooks'))) {
    for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
      const resolved = path.resolve(path.dirname(mdFile), link);
      assert.equal(resolved.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${link}`);
      assert.equal(fs.existsSync(resolved), true, `Broken markdown link in ${mdFile}: ${link}`);
    }
  }
});

test('adapters/MATRIX.md and per-host READMEs enforce E10 line-level honesty and cover all 8 mapping areas', () => {
  const matrixPath = path.join(REPO_ROOT, 'adapters', 'MATRIX.md');
  assert.equal(fs.existsSync(matrixPath), true, 'Missing adapters/MATRIX.md');
  const matrixText = fs.readFileSync(matrixPath, 'utf8');

  assert.match(matrixText, /claude.*manifest-and-hook-validated/i);
  assert.match(matrixText, /agy.*manifest-and-hook-validated.*unverified-live/i);
  assert.match(matrixText, /codex.*manifest-and-hook-validated.*unverified-live/i);
  assert.match(matrixText, /opencode.*unverified-live/i);
  assert.match(matrixText, /cursor.*unsupported/i);

  const matrixLines = matrixText.split(/\r?\n/);
  const opencodeLines = matrixLines.filter((l) => /opencode/i.test(l));
  const cursorLines = matrixLines.filter((l) => /cursor/i.test(l));
  assert.ok(opencodeLines.length >= 1);
  assert.ok(cursorLines.length >= 1);

  for (const line of opencodeLines) {
    if (/\blive-tested\b|\bverified-live\b/i.test(line)) {
      assert.match(line, /unverified-live/i, `Honesty violation on opencode line: ${line}`);
    }
  }
  for (const line of cursorLines) {
    if (/\blive-tested\b|\bverified-live\b/i.test(line)) {
      assert.match(line, /unverified/i, `Honesty violation on cursor line: ${line}`);
    }
  }

  const hosts = ['claude', 'agy', 'codex', 'opencode', 'cursor'];
  for (const host of hosts) {
    const readmePath = path.join(REPO_ROOT, 'adapters', host, 'README.md');
    assert.equal(fs.existsSync(readmePath), true, `Missing adapters/${host}/README.md`);
    for (const forbidden of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'adapters', host, forbidden)), false);
    }
  }

  const adapterMdFiles = listMarkdownFilesRecursive(path.join(REPO_ROOT, 'adapters'));
  for (const mdFile of adapterMdFiles) {
    for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
      const resolved = path.resolve(path.dirname(mdFile), link);
      assert.equal(resolved.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${link}`);
      assert.equal(fs.existsSync(resolved), true, `Broken markdown link in ${mdFile}: ${link}`);
    }
  }

  const combined = adapterMdFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n').toLowerCase();
  for (const dim of ['discovery', 'launch', 'model', 'worktree', 'checkpoint', 'verification', 'ci', 'wakeup']) {
    const ok = dim === 'ci' ? /\bci\b/.test(combined) : combined.includes(dim);
    assert.equal(ok, true, `adapters/ docs missing mapping dimension "${dim}"`);
  }
});

test('E10 CLI behavior honestly blocks cursor and opencode semantic routing and flags missing wake daemon', () => {
  const cursorBudget = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--host', 'cursor', '--json']);
  assert.equal(cursorBudget.status, 2);
  assert.equal(cursorBudget.json?.status, 'BLOCKED');
  assert.equal(cursorBudget.json?.unsupported, true);
  assert.equal(cursorBudget.json?.tier, null);

  const cursorToolBudget = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'cursor', '--json']);
  assert.equal(cursorToolBudget.status, 2);
  assert.equal(cursorToolBudget.json?.status, 'BLOCKED');
  assert.equal(cursorToolBudget.json?.unsupported, true);
  assert.equal(cursorToolBudget.json?.tier, null);

  const escalateHigh = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate', '--json']);
  assert.equal(escalateHigh.status, 0);
  assert.equal(escalateHigh.json?.tier, 'T4');

  const escalateLow = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'low', '--escalate', '--json']);
  assert.equal(escalateLow.status, 0);
  assert.equal(escalateLow.json?.tier, 'T1');

  const opencodeSemantic = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'med', '--host', 'opencode', '--json']);
  assert.equal(opencodeSemantic.status, 2);
  assert.equal(opencodeSemantic.json?.status, 'BLOCKED');
  assert.equal(opencodeSemantic.json?.host_status, 'unverified-live');
  assert.equal(opencodeSemantic.json?.tier, null);

  const opencodeTool = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'opencode', '--json']);
  assert.equal(opencodeTool.status, 0);
  assert.equal(opencodeTool.json?.tier, 'T0');
  assert.equal(opencodeTool.json?.host_status, 'unverified-live');

  const opencodePreflight = runSp(['route-preflight', '--prompt', 'fix bug', '--host', 'opencode', '--json']);
  assert.equal(opencodePreflight.status, 0);
  assert.equal(opencodePreflight.json?.host_capabilities?.opencode?.available, false);
  assert.equal(opencodePreflight.json?.host_capabilities?.opencode?.status, 'unverified-live');

  const codexWake = runSp(['route-preflight', '--prompt', 'run unattended overnight loop', '--host', 'codex', '--json']);
  assert.equal(codexWake.status, 0);
  assert.equal(codexWake.json?.clarification_needed, true);
  assert.equal(codexWake.json?.host_capabilities?.background_wake_daemon, false);
});

test('registry/capabilities.json and UPSTREAM.md register all M3 capabilities cleanly', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(reg.capabilities.length >= 99);

  const ids = new Set();
  let roleCount = 0;
  for (const cap of reg.capabilities) {
    assert.equal(ids.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    ids.add(cap.id);
    if (cap.kind === 'role') roleCount++;
    assert.equal(fs.existsSync(path.join(REPO_ROOT, cap.path)), true, `Missing path for ${cap.id}: ${cap.path}`);
  }
  assert.equal(roleCount, 7);

  for (const expectedId of [
    'checkpoint-engine',
    'context-compiler',
    'budget-router',
    'checkpoint-resume',
    'model-routing',
    'execution-routing',
    'adapter-claude',
    'adapter-agy',
    'adapter-codex',
    'adapter-opencode',
    'adapter-matrix',
    'adapter-cursor',
    'checkpoint',
    'session-pickup',
    'recall',
    'guard-context',
    'budget-management',
  ]) {
    assert.equal(ids.has(expectedId), true, `Missing M3 capability in registry: ${expectedId}`);
  }

  const upstream = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
  assert.match(upstream, /###\s+4\.4\s+M3\s+Context/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
});

test('Negative packaging controls: missing adapter path or broken playbook link fails sp validate (E23)', (t) => {
  const tmpDir = makeTempBundleCopy('neg-e23');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.rmSync(path.join(tmpDir, 'adapters', 'claude', 'README.md'));
  const pbPath = path.join(tmpDir, 'playbooks', 'checkpoint-resume.md');
  fs.appendFileSync(pbPath, '\n- [Broken Target](../does-not-exist.md)\n');

  const res = runSp(['validate', '--root', tmpDir, '--json']);
  assert.equal(res.status, 1);
  const codes = new Set((res.json?.errors || []).map((e) => e.code));
  assert.equal(codes.has('E23_BROKEN_CAPABILITY_PATH'), true);
  assert.equal(codes.has('E23_BROKEN_MD_LINK'), true);
});

test('Strict sp validate and live host validators (claude, agy) pass on repository root', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
  const spStrict = runSp(['validate', '--strict', '--json']);
  assert.equal(spStrict.status, 0, spStrict.stdout + spStrict.stderr);
  assert.equal(spStrict.json?.valid, true);
  assert.deepEqual(spStrict.json?.errors, []);
  assert.deepEqual(spStrict.json?.warnings, []);
  assert.ok((spStrict.json?.capabilitiesCount ?? 0) >= 99);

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
