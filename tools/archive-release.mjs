#!/usr/bin/env node
// Maintainer-only release step. Never upload staging metadata as a checksum list for downloads.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { computeBundleDigest, packageRelease } from './package-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tar = process.platform === 'linux' ? 'bsdtar' : 'tar';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function checkSource(commit, version) {
  const top = fs.realpathSync.native(git('rev-parse', '--show-toplevel'));
  if (path.relative(top, fs.realpathSync.native(root)) !== '') {
    throw new Error('Use the release helper from the root of the intended checkout');
  }
  if (!/^[0-9a-f]{40}$/.test(commit) || git('rev-parse', 'HEAD') !== commit) {
    throw new Error('Expected --commit to match the full release HEAD');
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(version) || read(path.join(root, 'package.json')).version !== version) {
    throw new Error('Expected a valid SemVer --version matching package.json');
  }
  if (git('status', '--porcelain', '--untracked-files=all')) throw new Error('Release checkout must be clean');
}

function verifyExtracted(file, target, profile, version, expected) {
  fs.mkdirSync(target);
  execFileSync(tar, ['-xf', file, '-C', target]);
  const actual = computeBundleDigest(target);
  if (actual.digest !== expected.digest || actual.fileCount !== expected.fileCount) {
    throw new Error(`Extracted contents differ from staged ${profile} bundle`);
  }
  const validation = JSON.parse(execFileSync(process.execPath, ['bin/sp.mjs', 'validate', '--root', target, '--strict', '--json'],
    { cwd: target, encoding: 'utf8' }));
  if (!validation.valid || validation.bundleProfile !== profile || read(path.join(target, 'package.json')).version !== version) {
    throw new Error(`Invalid extracted ${profile} bundle or version`);
  }
}

function build(tmp, out, commit, version, { verifyHosts = true } = {}) {
  // Only committed bytes: checkout-local files, ignored files and old dist/ never enter the source snapshot.
  const snapshot = path.join(tmp, 'source.tar');
  const source = path.join(tmp, 'source');
  fs.mkdirSync(source);
  git('archive', '--format=tar', '--output', snapshot, commit);
  execFileSync(tar, ['-xf', snapshot, '-C', source]);
  const staged = packageRelease({ rootDir: source, outDir: path.join(tmp, 'staging'), version, verifyHosts });
  if (!staged.ok) throw new Error(staged.error);
  const published = path.join(tmp, 'assets');
  fs.mkdirSync(published);
  const mtime = '@' + git('show', '-s', '--format=%ct', commit);
  const manifest = { name: staged.name, version, source_commit: commit, liveSession: 'not-run', archives: {} };
  const staging = read(staged.manifestFile);
  for (const [profile, info] of Object.entries({ unified: staging.unified, ...staging.hosts })) {
    const dir = path.join(staged.outDir, info.relDir);
    const { files } = computeBundleDigest(dir);
    const raw = path.join(tmp, profile + '.tar');
    // Convert a sorted ustar first so ZIP extra fields cannot retain filesystem access or creation times.
    execFileSync(tar, ['-cf', raw, '--format=ustar', '--mtime', mtime, '--uid', '0', '--gid', '0',
      '--uname', 'root', '--gname', 'root', '--null', '-T', '-'],
      { cwd: dir, input: files.map((f) => f.relPath + '\0').join('') });
    for (const ext of profile === 'unified' ? ['zip', 'tar.gz'] : ['zip']) {
      const name = `stackpowers-v${version}-${profile}.${ext}`;
      const file = path.join(published, name);
      if (ext === 'zip') execFileSync(tar, ['-cf', file, '--format=zip', '@' + raw]);
      else fs.writeFileSync(file, gzipSync(fs.readFileSync(raw)));
      verifyExtracted(file, path.join(tmp, 'check-' + name), profile, version, info);
      manifest.archives[name] = {
        profile, sha256: sha256(file), fileCount: info.fileCount, digest: info.digest,
        validator: info.liveValidation?.validator ?? 'sp-strict',
      };
    }
  }
  if (Object.keys(manifest.archives).length !== 7) throw new Error('Incomplete release archive set');
  fs.writeFileSync(path.join(published, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const sums = fs.readdirSync(published).sort().map((file) => sha256(path.join(published, file)) + '  ' + file + '\n');
  fs.writeFileSync(path.join(published, 'SHA256SUMS.txt'), sums.join(''));
  checkSource(commit, version);
  fs.mkdirSync(out);
  for (const file of fs.readdirSync(published)) {
    const src = path.join(published, file);
    const dst = path.join(out, file);
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    if (sha256(dst) !== sha256(src)) throw new Error(`Output checksum mismatch for ${file}`);
  }
}

function main() {
  const { values: { commit, version, out, 'skip-verify-hosts': skipVerifyHosts } } = parseArgs({
    options: {
      commit: { type: 'string' },
      version: { type: 'string' },
      out: { type: 'string' },
      'skip-verify-hosts': { type: 'boolean', default: false },
    },
  });
  if (!out || !commit || !version) {
    throw new Error('Usage: node tools/archive-release.mjs --commit <sha> --version <x.y.z> --out <new-dir> [--skip-verify-hosts]');
  }
  if (fs.existsSync(out)) throw new Error('Release output already exists; choose a fresh directory');
  checkSource(commit, version);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-release-'));
  try {
    build(tmp, out, commit, version, { verifyHosts: !skipVerifyHosts });
    console.log(`Verified seven archives for v${version} at ${commit} in ${out}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
