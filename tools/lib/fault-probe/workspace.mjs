import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTestOrVerifierFile, normalizePosix } from '../diff-core.mjs';
import { parseCommandFormDriver } from './runtime.mjs';

export const COPY_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '__pycache__',
  '.pytest_cache',
  'target',
  '.venv',
  'venv',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
]);

export function copyWorkspaceTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcAbs = path.join(srcDir, entry.name);
    const dstAbs = path.join(dstDir, entry.name);
    if (entry.name === 'node_modules') {
      try {
        if (fs.statSync(srcAbs).isDirectory()) {
          fs.symlinkSync(path.resolve(srcAbs), dstAbs, process.platform === 'win32' ? 'junction' : 'dir');
        }
      } catch {
        // Ignore broken symlink or platform symlink restriction
      }
      continue;
    }
    if (COPY_EXCLUDED_DIRS.has(entry.name)) {
      continue;
    }
    if (entry.isDirectory()) {
      copyWorkspaceTree(srcAbs, dstAbs);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcAbs, dstAbs);
    }
  }
}

export function isProbeTestSupportFile(filePath = '') {
  if (isTestOrVerifierFile(filePath)) return true;
  const norm = normalizePosix(filePath);
  if (!norm) return false;
  return (
    /(?:^|\/)(?:test[-_]?(?:utils?|helpers?)|testing)\//i.test(norm) ||
    /(?:^|\/)(?:conftest\.py|(?:[^/]*[-_.])?test[-_.]helpers?\.[^/]+)$/i.test(norm)
  );
}

export function resolveDriverTarget(resolvedRepo, effectiveDriver, runtime = null) {
  const directAbs = path.isAbsolute(effectiveDriver)
    ? path.resolve(effectiveDriver)
    : path.resolve(resolvedRepo, effectiveDriver);
  let absDriver = directAbs;
  let effectiveRuntime = runtime || null;
  let driverPreArgs = [];
  let driverExtraArgs = [];
  if (!fs.existsSync(directAbs) || !fs.statSync(directAbs).isFile()) {
    const parsedCmd = parseCommandFormDriver(effectiveDriver);
    if (parsedCmd) {
      const candidateAbs = path.isAbsolute(parsedCmd.target)
        ? path.resolve(parsedCmd.target)
        : path.resolve(resolvedRepo, parsedCmd.target);
      if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
        absDriver = candidateAbs;
        if (!effectiveRuntime) effectiveRuntime = parsedCmd.runtime;
        driverPreArgs = parsedCmd.preArgs;
        driverExtraArgs = parsedCmd.extraArgs;
      }
    }
  }
  return { absDriver, effectiveRuntime, driverPreArgs, driverExtraArgs };
}

export function prepareProbeWorkspace(gitRoot, resolvedRepo, absDriver) {
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-fault-probe-'));
  try {
    copyWorkspaceTree(gitRoot, tmpWorkspace);
    const safeReal = (p) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    const realGitRoot = safeReal(gitRoot);
    const realResolvedRepo = safeReal(resolvedRepo);
    const realAbsDriver = safeReal(absDriver);
    const relRepoFromGit = path.relative(realGitRoot, realResolvedRepo);
    const repoInsideGit = !relRepoFromGit.startsWith('..') && !path.isAbsolute(relRepoFromGit);
    const tmpCwd = repoInsideGit && relRepoFromGit ? path.join(tmpWorkspace, relRepoFromGit) : tmpWorkspace;
    const relDriverFromGit = path.relative(realGitRoot, realAbsDriver);
    const driverInsideGit = !relDriverFromGit.startsWith('..') && !path.isAbsolute(relDriverFromGit);
    const probeDriver = driverInsideGit ? path.join(tmpWorkspace, relDriverFromGit) : absDriver;
    return { tmpWorkspace, tmpCwd, probeDriver };
  } catch (err) {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    throw err;
  }
}
