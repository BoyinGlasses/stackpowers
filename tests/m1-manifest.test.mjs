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

function runSp(args) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function makeTempBundleCopy(label) {
  const tmpDir = path.join(REPO_ROOT, '.stackpowers', 'runs', `test-manifest-${label}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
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
    'registry',
    'schemas',
    'bin',
    'tools',
  ];
  for (const item of copyItems) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(tmpDir, item), { recursive: true });
  }
  return tmpDir;
}

test('sp validate --strict --json passes on repository root', () => {
  const res = runSp(['validate', '--strict', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.warnings, []);
  assert.ok(parsed.skillsCount >= 1);
  assert.ok(parsed.capabilitiesCount >= 10);
});

test('E23: sp validate detects broken markdown reference and broken registry path', () => {
  const tmpDir = makeTempBundleCopy('e23');
  try {
    const skillFile = path.join(tmpDir, 'skills', 'using-stackpowers', 'SKILL.md');
    fs.appendFileSync(skillFile, '\n- [Missing Ref](references/does-not-exist.md)\n');

    const regFile = path.join(tmpDir, 'registry', 'capabilities.json');
    const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    reg.capabilities[0].path = 'skills/using-stackpowers/MISSING.md';
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.valid, false);
    const codes = new Set(parsed.errors.map((e) => e.code));
    assert.ok(codes.has('E23_BROKEN_MD_LINK'));
    assert.ok(codes.has('E23_BROKEN_CAPABILITY_PATH'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sp validate rejects extra YAML frontmatter keys, unsafe bash hooks, root AGENTS.md, and non-empty Codex hooks', () => {
  const tmpDir = makeTempBundleCopy('frontmatter-hooks');
  try {
    const skillFile = path.join(tmpDir, 'skills', 'using-stackpowers', 'SKILL.md');
    const originalSkill = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(
      skillFile,
      originalSkill.replace('description:', 'routes: [feature]\ndescription:'),
    );

    const claudeHooks = path.join(tmpDir, 'hooks', 'hooks.json');
    fs.writeFileSync(
      claudeHooks,
      JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'bash hooks/session-start.sh' }] }],
        },
      }),
    );

    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# root rule not allowed\n');

    const codexManifest = path.join(tmpDir, '.codex-plugin', 'plugin.json');
    const codex = JSON.parse(fs.readFileSync(codexManifest, 'utf8'));
    delete codex.hooks;
    fs.writeFileSync(codexManifest, JSON.stringify(codex, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    const codes = new Set(parsed.errors.map((e) => e.code));
    assert.ok(codes.has('SKILL_FORBIDDEN_FRONTMATTER_KEYS'));
    assert.ok(codes.has('HOOK_UNSAFE_SHELL'));
    assert.ok(codes.has('FORBIDDEN_ROOT_RULE_FILE'));
    assert.ok(codes.has('CODEX_HOOKS_NOT_EMPTY_OBJECT'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unimplemented M2-M5 subcommands explicitly exit non-zero (code 2)', () => {
  for (const cmd of ['scope', 'verify', 'checkpoint', 'context', 'budget', 'task', 'graph', 'integration', 'eval']) {
    const res = runSp([cmd, '--json']);
    assert.equal(res.status, 2, `Expected exit 2 for unimplemented command ${cmd}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.status, 'UNIMPLEMENTED');
  }
});

test('live host validators (claude & agy) succeed when binaries exist', () => {
  const claudeRes = (() => {
    try {
      const out = execFileSync('claude', ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', REPO_ROOT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
    }
  })();
  assert.equal(claudeRes.status, 0, claudeRes.out);

  const agyRes = (() => {
    try {
      const out = execFileSync('agy', ['plugin', 'validate', '--json', REPO_ROOT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
    }
  })();
  assert.equal(agyRes.status, 0, agyRes.out);
});
