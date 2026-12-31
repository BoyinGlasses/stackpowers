import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const PACKAGER_CLI = path.join(REPO_ROOT, 'tools', 'package-release.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNode(scriptPath, args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: 0, stdout, stderr: '', json };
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

function listFilesRecursivePosix(baseDir, excludeRel = null) {
  const out = [];
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(baseDir, full).split(path.sep).join('/');
        if (excludeRel && rel === excludeRel) continue;
        out.push(rel);
      }
    }
  }
  walk(baseDir);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

function copyBundleTree(targetDir) {
  const items = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'CHANGELOG.md',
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
    'integrations',
    'docs',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of items) {
    const src = path.join(REPO_ROOT, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(targetDir, item), {
      recursive: true,
      filter: (p) => !p.includes(`${path.sep}.agents${path.sep}teamwork`),
    });
  }
}

test('tools/package-release.mjs passes syntax check and --help exits 0', () => {
  execFileSync(process.execPath, ['--check', PACKAGER_CLI], { cwd: REPO_ROOT, stdio: 'pipe' });

  const helpPlain = runNode(PACKAGER_CLI, ['--help']);
  assert.equal(helpPlain.status, 0);
  assert.match(helpPlain.stdout, /Usage:\s+node\s+tools\/package-release\.mjs/);
  assert.match(helpPlain.stdout, /--verify-hosts/);

  const helpJson = runNode(PACKAGER_CLI, ['--help', '--json']);
  assert.equal(helpJson.status, 0);
  assert.equal(helpJson.json?.ok, true);
  assert.match(helpJson.json?.usage || '', /--out/);
});

test('Positive release packaging with spaced --out path and --verify-hosts passes sp validate, strict host validators, SHA256SUMS, and manifest honesty', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-release ');
  const outDir = path.join(baseTmp, 'release out');

  const pkgRes = runNode(PACKAGER_CLI, ['--out', outDir, '--verify-hosts', '--json']);
  assert.equal(pkgRes.status, 0, `${pkgRes.stdout}\n${pkgRes.stderr}`);
  assert.equal(pkgRes.json?.ok, true);
  assert.equal(pkgRes.json?.valid, true);
  assert.ok(pkgRes.json?.bundleDir && fs.existsSync(pkgRes.json.bundleDir));

  // 1. Unified bundle passes strict sp validate
  const spVal = runNode(SP_CLI, ['validate', '--root', pkgRes.json.bundleDir, '--strict', '--json']);
  assert.equal(spVal.status, 0, `${spVal.stdout}\n${spVal.stderr}`);
  assert.equal(spVal.json?.valid, true);
  assert.deepEqual(spVal.json?.errors, []);
  assert.deepEqual(spVal.json?.warnings, []);
  assert.equal(spVal.json?.skillsCount, 9);
  assert.equal(fs.existsSync(path.join(pkgRes.json.bundleDir, 'registry')), false, 'unified bundle must exclude registry/');
  assert.equal(fs.existsSync(path.join(pkgRes.json.bundleDir, 'tools', 'package-release.mjs')), false, 'unified bundle must exclude dev packager');

  // 2. Clean Claude bundle passes claude plugin validate --profile directory --strict --json
  const claudeHostDir = path.join(outDir, 'hosts', 'claude');
  assert.equal(fs.existsSync(path.join(claudeHostDir, '.claude-plugin', 'marketplace.json')), false);
  assert.equal(fs.existsSync(path.join(claudeHostDir, 'plugin.json')), false);
  assert.equal(fs.existsSync(path.join(claudeHostDir, 'registry')), false, 'claude bundle must exclude registry/');
  assert.equal(fs.existsSync(path.join(claudeHostDir, 'tools', 'package-release.mjs')), false, 'claude bundle must exclude dev packager');
  const claudeBin = resolveHostBinary('claude');
  const claudeStdout = execFileSync(
    claudeBin,
    ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', claudeHostDir],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const claudeJson = JSON.parse(claudeStdout);
  assert.equal(claudeJson.success, true);
  assert.deepEqual(claudeJson.manifest?.errors || [], []);
  assert.deepEqual(claudeJson.manifest?.warnings || [], []);
  assert.deepEqual(claudeJson.directory?.findings || [], []);

  // 3. Clean Antigravity bundle passes agy plugin validate --strict --json with zero findings
  const agyHostDir = path.join(outDir, 'hosts', 'agy');
  assert.equal(fs.existsSync(path.join(agyHostDir, 'hooks', 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(agyHostDir, 'hooks', 'session-start.mjs')), true);
  const agyBin = resolveHostBinary('agy');
  const useCmd = process.platform === 'win32' && !agyBin.toLowerCase().endsWith('.exe');
  const agyStdout = execFileSync(
    useCmd ? 'cmd.exe' : agyBin,
    useCmd
      ? ['/c', agyBin, 'plugin', 'validate', '--strict', '--json', agyHostDir]
      : ['plugin', 'validate', '--strict', '--json', agyHostDir],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const agyJson = JSON.parse(agyStdout);
  assert.deepEqual(agyJson.findings || [], []);

  // 4. Codex manifest checks
  const codexHostDir = path.join(outDir, 'hosts', 'codex');
  const codexPlugin = JSON.parse(fs.readFileSync(path.join(codexHostDir, '.codex-plugin', 'plugin.json'), 'utf8'));
  const codexMarket = JSON.parse(fs.readFileSync(path.join(codexHostDir, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  assert.equal(codexPlugin.hooks, './hooks/codex-hooks.json');
  assert.ok(fs.existsSync(path.resolve(codexHostDir, codexPlugin.hooks)));
  assert.ok(fs.existsSync(path.join(codexHostDir, 'hooks', 'session-start.mjs')));
  assert.ok(fs.existsSync(path.join(codexHostDir, 'hooks', 'gate-hook.mjs')));
  assert.ok(!fs.existsSync(path.join(codexHostDir, 'hooks', 'hooks.json')));
  assert.equal(fs.existsSync(path.resolve(codexHostDir, codexPlugin.skills)), true);
  assert.ok(Array.isArray(codexMarket.plugins) && codexMarket.plugins.length >= 1);

  // 5. OpenCode ESM import check
  const opencodeEntry = pathToFileURL(path.join(outDir, 'hosts', 'opencode', 'index.js')).href;
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import(process.argv[1]).then((m) => { if (!m.default && !m.StackpowersPlugin) process.exit(1); });',
      opencodeEntry,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );

  // 6. SHA256SUMS.txt matches every staged file on disk in sorted POSIX order
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  const sumsLines = fs.readFileSync(sumsPath, 'utf8').trim().split(/\r?\n/);
  const expectedFiles = listFilesRecursivePosix(outDir, 'SHA256SUMS.txt');
  assert.equal(sumsLines.length, expectedFiles.length);

  const recordedPaths = [];
  for (const line of sumsLines) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(m, `Malformed SHA256SUMS.txt line: ${line}`);
    const [, expectedDigest, relPosix] = m;
    recordedPaths.push(relPosix);
    const actualAbs = path.join(outDir, ...relPosix.split('/'));
    assert.equal(fs.existsSync(actualAbs), true, `Missing checksummed file: ${relPosix}`);
    const actualDigest = crypto.createHash('sha256').update(fs.readFileSync(actualAbs)).digest('hex');
    assert.equal(actualDigest, expectedDigest, `Checksum mismatch for ${relPosix}`);
  }
  assert.deepEqual(recordedPaths, expectedFiles);

  // 7. release-manifest.json honesty check
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8'));
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.hosts?.opencode?.supportStatus, 'unverified-live');
  assert.equal(manifest.hosts?.cursor?.supportStatus, 'unverified-live');
  assert.equal(manifest.hosts?.cursor?.staged, true);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'cursor', '.cursor-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'cursor', '.cursor', 'rules', 'stackpowers.mdc')), true);
  assert.equal(manifest.hosts?.claude?.liveValidation?.ok, true);
  assert.equal(manifest.hosts?.agy?.liveValidation?.ok, true);
  for (const info of Object.values(manifest.hosts)) {
    assert.equal(info.liveSession, 'not-run');
    assert.doesNotMatch(info.liveValidation.validator, /[\\/:]/, 'must not publish a local binary path');
  }
});

test('Release packager produces deterministic SHA256SUMS.txt and release-manifest.json across repeat runs and supports --host filters', (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-det-');
  const outDir = path.join(baseTmp, 'release');

  const run1 = runNode(PACKAGER_CLI, ['--out', outDir, '--json']);
  assert.equal(run1.status, 0, `${run1.stdout}\n${run1.stderr}`);
  const sums1 = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8');
  const manifest1 = fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8');

  const run2 = runNode(PACKAGER_CLI, ['--out', outDir, '--json']);
  assert.equal(run2.status, 0, `${run2.stdout}\n${run2.stderr}`);
  const sums2 = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8');
  const manifest2 = fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8');

  assert.equal(sums2, sums1);
  assert.equal(manifest2, manifest1);

  const singleHostOut = path.join(baseTmp, 'claude-only');
  const singleRes = runNode(PACKAGER_CLI, ['--out', singleHostOut, '--host', 'claude', '--json']);
  assert.equal(singleRes.status, 0, `${singleRes.stdout}\n${singleRes.stderr}`);
  assert.equal(singleRes.json?.bundleDir, null);
  assert.equal(fs.existsSync(path.join(singleHostOut, 'hosts', 'claude', '.claude-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(singleHostOut, 'hosts', 'claude', 'registry')), false);
  assert.equal(fs.existsSync(path.join(singleHostOut, 'hosts', 'claude', 'tools', 'package-release.mjs')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'unified', 'registry')), false);
  assert.equal(fs.existsSync(path.join(singleHostOut, 'hosts', 'agy')), false);
});

test('E23: a conflicting --version must not replace previously staged output', (t) => {
  const outDir = makeTempDir(t, 'sp-m5-version-');
  const sentinels = ['unified/old', 'hosts/codex/old', 'release-manifest.json', 'SHA256SUMS.txt'];
  for (const file of sentinels) {
    fs.mkdirSync(path.dirname(path.join(outDir, file)), { recursive: true });
    fs.writeFileSync(path.join(outDir, file), 'existing release');
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const bad = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'cursor', '--version', version + '-mismatch', '--json']);
  assert.equal(bad.status, 1, 'a version label must not override package.json');
  assert.equal(bad.json?.errors[0].code, 'RELEASE_VERSION_MISMATCH');
  assert.deepEqual(listFilesRecursivePosix(outDir), [...sentinels].sort());
  for (const file of sentinels) assert.equal(fs.readFileSync(path.join(outDir, file), 'utf8'), 'existing release');

  const ok = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'cursor', '--version=' + version, '--json']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const file of ['release-manifest.json', 'hosts/cursor/package.json', 'hosts/cursor/.cursor-plugin/plugin.json']) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, file), 'utf8')).version, version, file);
  }
});

test('E23: strict validation rejects drift in each versioned manifest before staging', (t) => {
  const tmp = makeTempDir(t, 'sp-m5-drift-');
  const root = path.join(tmp, 'source');
  const out = path.join(tmp, 'should-not-exist');
  copyBundleTree(root);
  const validate = () => runNode(SP_CLI, ['validate', '--root', root, '--strict', '--json']);
  const control = validate();
  assert.equal(control.status, 0, control.stdout + control.stderr);
  const files = ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json',
    '.claude-plugin/marketplace.json', 'registry/capabilities.json'];
  for (const rel of files) {
    const file = path.join(root, rel);
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entry = manifest.plugins ? manifest.plugins.find((p) => p.name === 'stackpowers') : manifest;
    entry.version += '-stale';
    fs.writeFileSync(file, JSON.stringify(manifest));
  }
  const invalid = validate();
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  const rejected = runNode(PACKAGER_CLI, ['--root', root, '--out', out, '--host', 'codex', '--json']);
  assert.equal(rejected.status, 1);
  for (const result of [invalid, rejected]) {
    assert.deepEqual(result.json?.errors.filter((e) => e.code === 'RELEASE_VERSION_MISMATCH')
      .map((e) => e.file).sort(), files.sort());
  }
  assert.equal(fs.existsSync(out), false);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  assert.ok(validate().json?.errors.some((e) => e.file === 'package.json' && e.code === 'INVALID_PACKAGE_VERSION'));
});

test('E23: the on-disk manifest is portable and never claims a live session', (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-portable-');
  const out = path.join(baseTmp, 'fresh');
  const result = runNode(PACKAGER_CLI, ['--out', out, '--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const manifest = JSON.parse(fs.readFileSync(result.json.manifestFile, 'utf8'));
  assert.equal(manifest.source_commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim());
  assert.equal(result.json.bundleDir, path.join(out, 'unified'), 'local CLI paths remain usable');
  assert.equal(manifest.bundleDir, 'unified');
  assert.equal(manifest.outDir, '.');
  assert.equal(manifest.manifestFile, 'release-manifest.json');
  assert.equal(manifest.checksumsFile, 'SHA256SUMS.txt');
  assert.equal(manifest.unified.dir, 'unified');
  for (const [host, info] of Object.entries(manifest.hosts)) {
    assert.equal(info.dir, 'hosts/' + host);
    assert.equal(result.json.hosts[host].dir, path.join(out, 'hosts', host));
    assert.notEqual(info.supportStatus, 'live-tested');
    assert.equal(info.liveSession, 'not-run');
    assert.equal('liveValidation' in info, false);
  }
});

test('release archives pin an exact checkout, survive extraction and checksum all download assets', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'tools', 'archive-release.mjs')), 'missing exact-SHA archive command');
  const tmp = makeTempDir(t, 'sp-m5-archive ');
  const root = path.join(tmp, 'fixture');
  const out = path.join(tmp, 'publication');
  copyBundleTree(root);
  for (const item of ['evals', 'fixtures', '.gitattributes']) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(root, item), { recursive: true });
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  fs.writeFileSync(path.join(root, '.gitignore'), 'tools/local-only.txt\n');
  git('init', '-q');
  git('add', '--', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: capture release fixture');
  const commit = git('rev-parse', 'HEAD');
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { version } = read(path.join(root, 'package.json'));
  const cli = path.join(root, 'tools', 'archive-release.mjs');
  fs.writeFileSync(path.join(root, 'tools', 'local-only.txt'), 'not committed');
  const build = (sha, ver) => runNode(cli, ['--out', out, '--commit', sha, '--version', ver], root);
  assert.match(build('0'.repeat(40), version).stderr, /commit.*HEAD/);
  assert.match(build(commit, '0.0.0').stderr, /version.*package.json/);
  assert.equal(fs.existsSync(out), false);

  const dirty = path.join(root, 'uncommitted.txt');
  fs.writeFileSync(dirty, 'must not ship');
  assert.match(build(commit, version).stderr, /must be clean/);
  assert.equal(fs.existsSync(out), false);
  fs.unlinkSync(dirty);
  const result = build(commit, version);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const names = ['agy', 'claude', 'codex', 'cursor', 'opencode', 'unified']
    .map((host) => `stackpowers-v${version}-${host}.zip`);
  names.push(`stackpowers-v${version}-unified.tar.gz`);
  assert.deepEqual(fs.readdirSync(out).sort(), [...names, 'release-manifest.json', 'SHA256SUMS.txt'].sort());
  const manifest = read(path.join(out, 'release-manifest.json'));
  assert.equal(manifest.source_commit, commit);
  assert.equal(manifest.version, version);
  assert.equal(manifest.liveSession, 'not-run');
  assert.equal(JSON.stringify(manifest).includes('\\\\'), false, 'local paths are not public metadata');
  assert.deepEqual(Object.keys(manifest.archives).sort(), [...names].sort());
  const sums = [...names, 'release-manifest.json'].sort().map((name) => {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(out, name))).digest('hex');
    if (name !== 'release-manifest.json') assert.equal(manifest.archives[name].sha256, sha);
    return `${sha}  ${name}\n`;
  }).join('');
  assert.equal(fs.readFileSync(path.join(out, 'SHA256SUMS.txt'), 'utf8'), sums);
  assert.match(build(commit, version).stderr, /already exists/);
  assert.equal(fs.readFileSync(path.join(out, 'SHA256SUMS.txt'), 'utf8'), sums);
  for (const name of names) {
    const dir = path.join(tmp, name + '-extracted');
    fs.mkdirSync(dir);
    execFileSync(process.platform === 'linux' ? 'bsdtar' : 'tar', ['-xf', path.join(out, name), '-C', dir]);
    const profile = name.slice(`stackpowers-v${version}-`.length).split('.')[0];
    assert.equal(read(path.join(dir, 'package.json')).version, version);
    assert.equal(fs.existsSync(path.join(dir, 'registry')), false, name + ': staged archive must exclude registry/');
    assert.equal(fs.existsSync(path.join(dir, 'tools', 'package-release.mjs')), false, name + ': staged archive must exclude dev packager');
    const manifests = {
      claude: '.claude-plugin/plugin.json', agy: 'plugin.json',
      codex: '.codex-plugin/plugin.json', cursor: '.cursor-plugin/plugin.json',
    };
    for (const [host, file] of Object.entries(manifests)) {
      const expected = profile === host || (profile === 'unified' && host !== 'cursor');
      assert.equal(fs.existsSync(path.join(dir, file)), expected, name + ': ' + file);
      if (expected) assert.equal(read(path.join(dir, file)).version, version);
    }
    if (profile === 'unified') {
      assert.equal(read(path.join(dir, '.claude-plugin/marketplace.json')).plugins[0].version, version);
    }
    if (profile === 'codex' || profile === 'unified') {
      for (const file of ['.codex-plugin/plugin.json', 'hooks/codex-hooks.json', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs']) {
        assert.deepEqual(fs.readFileSync(path.join(dir, file)), fs.readFileSync(path.join(root, file)));
      }
    }
    const files = listFilesRecursivePosix(dir);
    assert.equal(files.includes('tools/local-only.txt'), false);
    assert.equal(files.length, manifest.archives[name].fileCount);
    const canonical = files.map((rel) => {
      const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
      return `${sha}  ${rel}\n`;
    }).join('');
    assert.equal(crypto.createHash('sha256').update(canonical).digest('hex'), manifest.archives[name].digest);
    assert.equal(manifest.archives[name].profile, profile);
  }
});

test('archive-release --skip-verify-hosts builds all 7 archives and records sp-strict honestly', {
  skip: process.platform === 'darwin' ? 'macOS stock tar lacks --mtime support' : false,
}, (t) => {
  const tmp = makeTempDir(t, 'sp-m5-archive-skip-');
  const root = path.join(tmp, 'fixture');
  const out = path.join(tmp, 'publication');
  copyBundleTree(root);
  for (const item of ['evals', 'fixtures', '.gitattributes']) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(root, item), { recursive: true });
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q');
  git('add', '--', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: skip-verify-hosts fixture');
  const commit = git('rev-parse', 'HEAD');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const res = runNode(path.join(root, 'tools', 'archive-release.mjs'), [
    '--out', out, '--commit', commit, '--version', version, '--skip-verify-hosts',
  ], root);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'release-manifest.json'), 'utf8'));
  assert.equal(manifest.source_commit, commit);
  assert.equal(manifest.version, version);
  assert.equal(manifest.liveSession, 'not-run');
  assert.equal(Object.keys(manifest.archives).length, 7);
  for (const info of Object.values(manifest.archives)) {
    assert.equal(info.validator, 'sp-strict');
  }
});

test('Negative control T2-F18-04: incomplete --root missing schemas/ and skills/using-stackpowers/ exits 1 without creating outDir', (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-neg-');
  const brokenRoot = path.join(baseTmp, 'broken-root');
  const outDir = path.join(baseTmp, 'should-not-exist');
  copyBundleTree(brokenRoot);

  fs.rmSync(path.join(brokenRoot, 'schemas'), { recursive: true, force: true });
  fs.rmSync(path.join(brokenRoot, 'skills', 'using-stackpowers'), { recursive: true, force: true });

  const res = runNode(PACKAGER_CLI, ['--root', brokenRoot, '--out', outDir, '--json']);
  assert.equal(res.status, 1, `Expected exit 1, got ${res.status}: ${res.stdout}`);
  assert.equal(res.json?.ok, false);
  assert.equal(res.json?.valid, false);
  assert.match(`${res.stdout}\n${res.stderr}`, /schemas|skills|using-stackpowers|missing/i);
  assert.equal(fs.existsSync(outDir), false, 'Should not create outDir when pre-validation fails');
});

test('Usage errors exit 2 for unknown flags, invalid --host, missing flag values, and nonexistent --root', (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-usage-');
  const outDir = path.join(baseTmp, 'out');

  const unknownFlag = runNode(PACKAGER_CLI, ['--out', outDir, '--bogus-flag', '--json']);
  assert.equal(unknownFlag.status, 2);
  assert.equal(unknownFlag.json?.ok, false);

  const badHost = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'bogus-host', '--json']);
  assert.equal(badHost.status, 2);
  assert.equal(badHost.json?.ok, false);

  const missingVal = runNode(PACKAGER_CLI, ['--out', '--json']);
  assert.equal(missingVal.status, 2);
  assert.equal(missingVal.json?.ok, false);

  const missingRoot = runNode(PACKAGER_CLI, ['--root', path.join(baseTmp, 'does-not-exist'), '--out', outDir, '--json']);
  assert.equal(missingRoot.status, 2);
  assert.equal(missingRoot.json?.ok, false);
});

test('Release packager cleans packager targets and scopes SHA256SUMS.txt when reusing --out across --host modes', (t) => {
  const baseTmp = makeTempDir(t, 'sp-m5-reuse-');
  const outDir = path.join(baseTmp, 'reuse-out');

  const agyRes = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'agy', '--json']);
  assert.equal(agyRes.status, 0, `${agyRes.stdout}\n${agyRes.stderr}`);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'agy', 'plugin.json')), true);

  const unrelatedPath = path.join(outDir, 'unrelated.txt');
  fs.writeFileSync(unrelatedPath, 'keep-me-untouched\n', 'utf8');
  fs.mkdirSync(path.join(outDir, 'hosts', 'claude'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'hosts', 'claude', 'stale.txt'), 'stale-claude\n', 'utf8');
  fs.mkdirSync(path.join(outDir, 'unified'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'unified', 'stale.txt'), 'stale-unified\n', 'utf8');

  const claudeRes = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'claude', '--json']);
  assert.equal(claudeRes.status, 0, `${claudeRes.stdout}\n${claudeRes.stderr}`);
  assert.equal(claudeRes.json?.ok, true);
  assert.equal(claudeRes.json?.bundleDir, null);

  assert.equal(fs.existsSync(path.join(outDir, 'unified')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'agy')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'claude', 'stale.txt')), false);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'claude', '.claude-plugin', 'plugin.json')), true);
  assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep-me-untouched\n');

  const claudeSums = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
  const claudeManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8'));
  assert.equal(claudeManifest.fileCount, claudeManifest.stagedFileCount + 1);
  assert.equal(claudeSums.length, claudeManifest.fileCount);

  const expectedClaudeFiles = [
    ...listFilesRecursivePosix(path.join(outDir, 'hosts', 'claude')).map((f) => `hosts/claude/${f}`),
    'release-manifest.json',
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const claudePaths = [];
  for (const line of claudeSums) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(m, `Malformed SHA256SUMS.txt line: ${line}`);
    const [, expectedDigest, relPosix] = m;
    assert.ok(
      relPosix === 'release-manifest.json' || relPosix.startsWith('hosts/claude/'),
      `Unexpected checksummed path: ${relPosix}`,
    );
    claudePaths.push(relPosix);
    const actualDigest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(outDir, ...relPosix.split('/'))))
      .digest('hex');
    assert.equal(actualDigest, expectedDigest, `Checksum mismatch for ${relPosix}`);
  }
  assert.deepEqual(claudePaths, expectedClaudeFiles);

  const allRes = runNode(PACKAGER_CLI, ['--out', outDir, '--host', 'all', '--json']);
  assert.equal(allRes.status, 0, `${allRes.stdout}\n${allRes.stderr}`);
  assert.equal(allRes.json?.ok, true);
  assert.ok(allRes.json?.bundleDir && fs.existsSync(path.join(outDir, 'unified', 'plugin.json')));
  for (const h of ['claude', 'agy', 'codex', 'opencode', 'cursor']) {
    assert.equal(fs.existsSync(path.join(outDir, 'hosts', h)), true, `Expected restored hosts/${h}`);
  }
  assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep-me-untouched\n');

  const allSums = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
  const allManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8'));
  assert.equal(allManifest.fileCount, allManifest.stagedFileCount + 1);
  assert.equal(allSums.length, allManifest.fileCount);
  assert.equal(allSums.some((line) => line.endsWith('  unrelated.txt')), false);

  const expectedAllFiles = listFilesRecursivePosix(outDir, 'SHA256SUMS.txt').filter((p) => p !== 'unrelated.txt');
  const allPaths = [];
  for (const line of allSums) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(m, `Malformed SHA256SUMS.txt line: ${line}`);
    const [, expectedDigest, relPosix] = m;
    allPaths.push(relPosix);
    const actualDigest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(outDir, ...relPosix.split('/'))))
      .digest('hex');
    assert.equal(actualDigest, expectedDigest, `Checksum mismatch for ${relPosix}`);
  }
  assert.deepEqual(allPaths, expectedAllFiles);
});
