import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '../manifest-validator.mjs';
import {
  ALL_ADAPTER_HOSTS,
  HOST_STAGERS,
  VALID_HOSTS,
  stageUnifiedBundle,
  toPosix,
} from './staging.mjs';
import { prevalidateSource, runHostVerifier } from './verify.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT = path.resolve(__dirname, '..', '..', '..');

function collectFilesWithSha256(baseDir, filterFn = null) {
  const results = [];
  if (!fs.existsSync(baseDir)) return results;

  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const relPath = toPosix(path.relative(baseDir, full));
        if (filterFn && !filterFn(relPath, full)) continue;
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        results.push({ relPath, sha256: hash });
      }
    }
  }

  walk(baseDir);
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return results;
}

export function computeBundleDigest(bundleDir) {
  const files = collectFilesWithSha256(bundleDir);
  const canonical = files.map((f) => `${f.sha256}  ${f.relPath}\n`).join('');
  const digest = crypto.createHash('sha256').update(canonical).digest('hex');
  return { fileCount: files.length, digest, files };
}

function collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed = null }) {
  const entries = [];
  if (includeUnified) {
    const uFiles = precomputed?.unified || collectFilesWithSha256(path.join(resolvedOut, 'unified'));
    for (const f of uFiles) {
      entries.push({ relPath: `unified/${f.relPath}`, sha256: f.sha256 });
    }
  }
  for (const h of targetHosts) {
    const hFiles = precomputed?.hosts?.[h] || collectFilesWithSha256(path.join(resolvedOut, 'hosts', h));
    for (const f of hFiles) {
      entries.push({ relPath: `hosts/${h}/${f.relPath}`, sha256: f.sha256 });
    }
  }
  if (fs.existsSync(manifestFile)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(manifestFile)).digest('hex');
    entries.push({ relPath: 'release-manifest.json', sha256: hash });
  }
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return entries;
}

function readGitCommit(rootDir) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return sha || 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export function packageRelease({
  rootDir = DEFAULT_ROOT,
  outDir = null,
  version = null,
  host = 'all',
  verifyHosts = false,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      error: `Source root directory does not exist: ${rootDir}`,
      errors: [{ code: 'INVALID_ROOT', file: '.', message: `Source root directory does not exist: ${rootDir}` }],
      warnings: [],
    };
  }

  if (!VALID_HOSTS.has(host)) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      error: `Unknown --host value "${host}". Expected one of: ${[...VALID_HOSTS].join(', ')}`,
      errors: [],
      warnings: [],
    };
  }

  const pre = prevalidateSource(resolvedRoot);
  if (!pre.valid) {
    const missingDesc = [...pre.errors, ...pre.warnings].map((item) => item.message || item.file).join('; ');
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      rootDir: resolvedRoot,
      error: `Source pre-validation failed: ${missingDesc}`,
      errors: pre.errors,
      warnings: pre.warnings,
    };
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
  const resolvedVersion = pkg.version;
  if (typeof resolvedVersion !== 'string' || !resolvedVersion.trim() || (version !== null && version !== resolvedVersion)) {
    const message = 'Release version must match a non-empty package.json version';
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      error: message,
      errors: [{ code: 'RELEASE_VERSION_MISMATCH', file: 'package.json', message }],
      warnings: [],
    };
  }
  const resolvedOut = path.resolve(outDir || path.join(resolvedRoot, 'dist'));
  fs.mkdirSync(resolvedOut, { recursive: true });

  const includeUnified = host === 'all' || host === 'unified';
  const targetHosts = host === 'all' ? ALL_ADAPTER_HOSTS : host === 'unified' ? [] : [host];

  const checksumsFile = path.join(resolvedOut, 'SHA256SUMS.txt');
  const manifestFile = path.join(resolvedOut, 'release-manifest.json');
  fs.rmSync(path.join(resolvedOut, 'unified'), { recursive: true, force: true });
  fs.rmSync(path.join(resolvedOut, 'hosts'), { recursive: true, force: true });
  fs.rmSync(manifestFile, { force: true });
  fs.rmSync(checksumsFile, { force: true });

  const precomputedHashes = { unified: null, hosts: {} };
  let bundleDir = null;
  let unifiedInfo = null;
  if (includeUnified) {
    bundleDir = path.join(resolvedOut, 'unified');
    stageUnifiedBundle(resolvedRoot, bundleDir, resolvedOut);
    const selfVal = validateBundle({ rootDir: bundleDir, strict: true });
    if (!selfVal.valid) {
      return {
        ok: false,
        valid: false,
        exitCode: 1,
        rootDir: resolvedRoot,
        bundleDir,
        error: `Staged unified bundle failed strict self-validation`,
        errors: selfVal.errors,
        warnings: selfVal.warnings,
      };
    }
    const stats = computeBundleDigest(bundleDir);
    precomputedHashes.unified = stats.files;
    unifiedInfo = {
      staged: true,
      dir: bundleDir,
      relDir: 'unified',
      fileCount: stats.fileCount,
      digest: stats.digest,
    };
  }

  const hostsMeta = {};
  for (const h of targetHosts) {
    const hostDir = path.join(resolvedOut, 'hosts', h);
    HOST_STAGERS[h](resolvedRoot, hostDir, resolvedOut, resolvedVersion);
    const hostVal = validateBundle({ rootDir: hostDir, strict: true });
    if (!hostVal.valid || hostVal.bundleProfile !== h) {
      const errors = [...hostVal.errors];
      if (hostVal.bundleProfile !== h) {
        errors.push({
          code: 'HOST_PROFILE_MISMATCH',
          file: `hosts/${h}`,
          message: `Expected staged host bundle profile "${h}", got "${hostVal.bundleProfile}"`,
        });
      }
      return {
        ok: false,
        valid: false,
        exitCode: 1,
        rootDir: resolvedRoot,
        outDir: resolvedOut,
        bundleDir,
        error: `Staged ${h} bundle failed strict self-validation`,
        errors,
        warnings: hostVal.warnings,
      };
    }
    const stats = computeBundleDigest(hostDir);
    precomputedHashes.hosts[h] = stats.files;
    hostsMeta[h] = {
      staged: true,
      dir: hostDir,
      relDir: `hosts/${h}`,
      // Historical CLI compatibility label, not a live-session result for this build.
      supportStatus: h === 'claude' ? 'manifest-and-hook-validated' : 'unverified-live',
      liveSession: 'not-run',
      fileCount: stats.fileCount,
      digest: stats.digest,
    };
    if (verifyHosts) {
      try {
        hostsMeta[h].liveValidation = runHostVerifier(h, hostDir);
      } catch (err) {
        return {
          ok: false,
          valid: false,
          exitCode: 1,
          rootDir: resolvedRoot,
          outDir: resolvedOut,
          bundleDir,
          error: `Host verification failed for ${h}: ${err.message}`,
          errors: [{ code: 'HOST_VERIFY_FAILED', file: `hosts/${h}`, message: err.message }],
          warnings: [],
        };
      }
    }
  }

  const stagedFilesCount =
    (unifiedInfo ? unifiedInfo.fileCount : 0) +
    Object.values(hostsMeta).reduce((acc, item) => acc + (item.staged ? item.fileCount : 0), 0);

  // Preserve absolute paths in the local API response, never in distributed metadata.
  const portable = (info) => ({ ...info, dir: info.relDir });
  const portableHosts = Object.fromEntries(Object.entries(hostsMeta).map(([key, info]) =>
    [key, { ...portable(info), supportStatus: info.liveValidation ? info.supportStatus : 'unverified-live' }]));
  const manifest = {
    name: pkg.name || 'stackpowers',
    version: resolvedVersion,
    source_commit: readGitCommit(resolvedRoot),
    bundleDir: unifiedInfo?.relDir ?? null,
    outDir: '.',
    unified: unifiedInfo && portable(unifiedInfo),
    hosts: portableHosts,
    checksumsFile: path.basename(checksumsFile),
    manifestFile: path.basename(manifestFile),
    stagedFileCount: stagedFilesCount,
    fileCount: stagedFilesCount + 1,
  };

  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const allHashed = collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed: precomputedHashes });
  const checksumLines = allHashed.map((entry) => `${entry.sha256}  ${entry.relPath}`);
  fs.writeFileSync(checksumsFile, `${checksumLines.join('\n')}\n`, 'utf8');

  if (allHashed.length !== manifest.fileCount) {
    manifest.fileCount = allHashed.length;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const updatedHashed = collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed: precomputedHashes });
    fs.writeFileSync(
      checksumsFile,
      `${updatedHashed.map((entry) => `${entry.sha256}  ${entry.relPath}`).join('\n')}\n`,
      'utf8',
    );
  }

  return {
    ok: true,
    valid: true,
    exitCode: 0,
    name: manifest.name,
    version: resolvedVersion,
    source_commit: manifest.source_commit,
    outDir: resolvedOut,
    bundleDir,
    hosts: hostsMeta,
    checksumsFile,
    manifestFile,
    fileCount: allHashed.length,
  };
}
