import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as shellAnalyzer from '../hooks/lib/shell-analyzer.mjs';
import { packageRelease } from '../tools/package-release.mjs';
import { validateBundle } from '../tools/lib/manifest-validator.mjs';
import { resolveDirectExecutableFromShim } from '../tools/lib/trigger-lint.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_LIB_DIR = path.join(REPO_ROOT, 'hooks', 'lib');
const SHELL_SUBMODULES = [
  'network-and-archives.mjs',
  'sp-cli.mjs',
  'file-refs.mjs',
  'git-command.mjs',
];

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function walkMjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function parseRelativeEsmImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const deps = [];
  const re = /(?:^|[\r\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    deps.push(path.resolve(path.dirname(filePath), m[1]));
  }
  return deps;
}

function resolveNpmCli() {
  if (process.platform !== 'win32') return { command: 'npm', prefixArgs: [] };
  const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCliJs)) return { command: process.execPath, prefixArgs: [npmCliJs] };
  const direct = resolveDirectExecutableFromShim(path.join(path.dirname(process.execPath), 'npm.cmd'));
  return direct || { command: 'npm', prefixArgs: [] };
}

test('RT3-SIZE-1: shell-analyzer and all hooks/lib/shell/*.mjs submodules are <= 450 LOC', () => {
  const files = [
    path.join(HOOKS_LIB_DIR, 'shell-analyzer.mjs'),
    ...SHELL_SUBMODULES.map((name) => path.join(HOOKS_LIB_DIR, 'shell', name)),
  ];
  const actualSubmodules = fs.readdirSync(path.join(HOOKS_LIB_DIR, 'shell'))
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  assert.deepEqual(actualSubmodules, [...SHELL_SUBMODULES].sort());

  for (const file of files) {
    assert.equal(fs.existsSync(file), true, `Missing module: ${file}`);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 450, `${path.relative(REPO_ROOT, file)} has ${lines} lines (> 450)`);
  }
});

test('RT3-SIZE-1: zero ESM import cycles across hooks/lib/**', () => {
  const files = walkMjsFiles(HOOKS_LIB_DIR);
  assert.ok(files.length >= 10, `Expected >= 10 hooks/lib modules, found ${files.length}`);

  const graph = new Map();
  for (const file of files) {
    const deps = parseRelativeEsmImports(file);
    for (const dep of deps) {
      assert.equal(fs.existsSync(dep), true, `Unresolved import from ${path.relative(REPO_ROOT, file)}: ${dep}`);
    }
    graph.set(file, deps);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next].map((p) => path.relative(REPO_ROOT, p)).join(' -> ');
        assert.fail(`ESM import cycle detected: ${cycle}`);
      }
      if (s === 0) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) {
    if ((state.get(file) || 0) === 0) visit(file);
  }
});

test('RT3-SIZE-1: shell-analyzer preserves all public exports and behavior', () => {
  const expectedExports = [
    'COPY_SHELL_EXE_RE',
    'DESTRUCTIVE_SHELL_EXE_RE',
    'GIT_FILE_WRITE_SUBCOMMANDS',
    'INLINE_CODE_EXES',
    'INLINE_CODE_VALUE_FLAGS',
    'INLINE_WRITE_API_RE',
    'NON_PATH_ARG_EXES',
    'NON_PATH_INLINE_LITERALS',
    'SEARCH_EXES',
    'SELF_APPROVER_RE',
    'analyzeShellCommands',
    'collectSegmentFileRefs',
    'extractRedirectRefs',
    'inlineCodeLiterals',
    'inspectSpCliCommand',
    'parseContractRevise',
    'unescapeRefPath',
  ];
  for (const name of expectedExports) {
    assert.ok(name in shellAnalyzer, `Missing export from shell-analyzer.mjs: ${name}`);
  }

  assert.equal(shellAnalyzer.DESTRUCTIVE_SHELL_EXE_RE.test('rm'), true);
  assert.equal(shellAnalyzer.COPY_SHELL_EXE_RE.test('cp'), true);
  assert.equal(shellAnalyzer.NON_PATH_ARG_EXES.has('git'), true);
  assert.equal(shellAnalyzer.INLINE_CODE_EXES.has('node'), true);
  assert.equal(shellAnalyzer.INLINE_CODE_VALUE_FLAGS.has('-e'), true);
  assert.equal(shellAnalyzer.NON_PATH_INLINE_LITERALS.has('utf8'), true);
  assert.equal(shellAnalyzer.INLINE_WRITE_API_RE.test('fs.writeFileSync'), true);
  assert.equal(shellAnalyzer.GIT_FILE_WRITE_SUBCOMMANDS.has('checkout'), true);
  assert.equal(shellAnalyzer.SEARCH_EXES.has('rg'), true);
  assert.equal(shellAnalyzer.SELF_APPROVER_RE.test('agent'), true);
  assert.equal(shellAnalyzer.unescapeRefPath('\\.env'), '.env');
  assert.deepEqual(shellAnalyzer.extractRedirectRefs('echo hi > out.txt'), [{ target: 'out.txt', write: true }]);
  assert.deepEqual(shellAnalyzer.inlineCodeLiterals("fs.readFileSync('.st'+'ack')"), ['.stack']);
  assert.equal(shellAnalyzer.inspectSpCliCommand('sp', ['contract', 'close'])?.kind, 'contract-close');
  assert.deepEqual(shellAnalyzer.parseContractRevise('sp', ['contract', 'revise']), {
    approved: false,
    contract: null,
    repo: null,
  });

  const cwd = path.resolve(os.tmpdir());
  const fileRefs = [];
  assert.equal(
    shellAnalyzer.collectSegmentFileRefs({ exe: 'curl', rest: ['-o', 'out.bin', 'https://example.com/a'], segDir: cwd, segMutating: false, fileRefs }),
    true,
  );
  assert.ok(fileRefs.some((r) => r.write && r.path === path.resolve(cwd, 'out.bin')));

  const gitPush = shellAnalyzer.analyzeShellCommands([{ command: 'git push origin main', cwd }]);
  assert.equal(gitPush.hasShellMutation, true);
  assert.ok(gitPush.actions.some((a) => a.kind === 'push'));

  const benign = shellAnalyzer.analyzeShellCommands([{ command: 'git status', cwd }]);
  assert.equal(benign.hasShellMutation, false);
  assert.deepEqual(benign.actions, []);
});

test('RT3-SIZE-1: packageRelease copies hooks/lib/shell/*.mjs into all 5 hook-bearing bundles and gate-hook imports cleanly', async (t) => {
  const outDir = makeTempDir(t, 'sp-v112-bundles-');
  const staged = packageRelease({ rootDir: REPO_ROOT, outDir, host: 'all' });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  const targets = [
    { name: 'unified', dir: staged.bundleDir },
    { name: 'claude', dir: staged.hosts.claude.dir },
    { name: 'agy', dir: staged.hosts.agy.dir },
    { name: 'codex', dir: staged.hosts.codex.dir },
    { name: 'opencode', dir: staged.hosts.opencode.dir },
  ];

  const cwd = path.resolve(os.tmpdir());
  for (const target of targets) {
    assert.ok(target.dir && fs.existsSync(target.dir), `Missing staged dir for ${target.name}`);
    for (const sub of SHELL_SUBMODULES) {
      const subPath = path.join(target.dir, 'hooks', 'lib', 'shell', sub);
      assert.equal(fs.existsSync(subPath), true, `${target.name} bundle missing hooks/lib/shell/${sub}`);
    }
    const val = validateBundle({ rootDir: target.dir, strict: true });
    assert.equal(val.valid, true, `${target.name} failed strict validateBundle: ${JSON.stringify(val.errors)}`);

    const gateHookPath = path.join(target.dir, 'hooks', 'gate-hook.mjs');
    const mod = await import(`${pathToFileURL(gateHookPath).href}?bundle=${target.name}`);
    assert.equal(typeof mod.analyzeShellCommands, 'function', `${target.name} gate-hook missing analyzeShellCommands`);
    const res = mod.analyzeShellCommands([{ command: 'git commit -m "test"', cwd }]);
    assert.equal(res.hasShellMutation, true);
    assert.ok(res.actions.some((a) => a.kind === 'commit'));
  }
});

test('RT3-SIZE-1: npm pack --dry-run stays within 768 KiB budget with >= 60 KiB headroom and < 360 entries', () => {
  const { command, prefixArgs } = resolveNpmCli();
  const proc = spawnSync(command, [...prefixArgs, 'pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const parsed = JSON.parse(proc.stdout);
  const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(packed && Array.isArray(packed.files), 'Expected npm pack --dry-run --json payload');

  const maxSize = 768 * 1024;
  const headroom = maxSize - packed.size;
  assert.ok(packed.size < maxSize, `Expected packed size < ${maxSize} bytes, got ${packed.size}`);
  assert.ok(headroom >= 60 * 1024, `Expected >= 60 KiB headroom under 768 KiB, got ${headroom} bytes`);
  assert.ok(packed.entryCount < 360, `Expected entryCount < 360, got ${packed.entryCount}`);

  const paths = new Set(packed.files.map((f) => f.path));
  for (const sub of SHELL_SUBMODULES) {
    assert.equal(paths.has(`hooks/lib/shell/${sub}`), true, `npm pack missing hooks/lib/shell/${sub}`);
  }
});
