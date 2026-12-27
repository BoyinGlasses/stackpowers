import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTestOrVerifierFile, normalizePosix } from '../diff-core.mjs';
import { SHELL_META_RE, parseSafeCommandForm, resolveContractDriverOptions } from '../verifier/command-form.mjs';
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
  const trimmed = String(effectiveDriver || '').trim();
  const directAbs = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRepo, trimmed);
  if (fs.existsSync(directAbs) && fs.statSync(directAbs).isFile()) {
    return {
      kind: 'script',
      absDriver: directAbs,
      effectiveRuntime: runtime || null,
      driverPreArgs: [],
      driverExtraArgs: [],
      polyglotSpec: null,
    };
  }

  // Preserve quoted single-file script command-form paths (e.g. `node "my verify/run check.mjs"`).
  const parsedCmd = parseCommandFormDriver(trimmed);
  if (parsedCmd) {
    if (parsedCmd.runtime === 'node' && parsedCmd.preArgs.includes('--test') && /[*?[\]{}]/.test(parsedCmd.target)) {
      return {
        kind: 'polyglot',
        absDriver: null,
        effectiveRuntime: runtime || 'node',
        driverPreArgs: [],
        driverExtraArgs: [],
        polyglotSpec: {
          kind: 'polyglot',
          runtime: 'node',
          bin: 'node',
          command: 'node',
          args: [...parsedCmd.preArgs, parsedCmd.target, ...parsedCmd.extraArgs],
        },
      };
    }
    const candidateAbs = path.isAbsolute(parsedCmd.target)
      ? path.resolve(parsedCmd.target)
      : path.resolve(resolvedRepo, parsedCmd.target);
    if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
      return {
        kind: 'script',
        absDriver: candidateAbs,
        effectiveRuntime: runtime || parsedCmd.runtime,
        driverPreArgs: parsedCmd.preArgs,
        driverExtraArgs: parsedCmd.extraArgs,
        polyglotSpec: null,
      };
    }
  }

  // Legacy compatibility: `node -e ... <script.mjs>` falls back to DRIVER_NOT_FOUND.
  if (/^node\s+(?:-e|--eval|-p|--print)\b/i.test(trimmed) && /\.[cm]?js$/i.test(trimmed)) {
    return {
      kind: 'script',
      absDriver: directAbs,
      effectiveRuntime: runtime || null,
      driverPreArgs: [],
      driverExtraArgs: [],
      polyglotSpec: null,
    };
  }

  if (SHELL_META_RE.test(trimmed)) {
    return {
      kind: 'blocked',
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Command-form verifier contains forbidden shell metacharacters: "${trimmed}"`,
      absDriver: directAbs,
      effectiveRuntime: runtime || null,
      driverPreArgs: [],
      driverExtraArgs: [],
      polyglotSpec: null,
    };
  }

  const contractDriver = resolveContractDriverOptions(trimmed);
  if (contractDriver.verifySpec) {
    const specTokens = [contractDriver.verifySpec.command, ...(contractDriver.verifySpec.args || [])];
    const parsed = parseSafeCommandForm(specTokens);
    if (parsed?.blocked) {
      return {
        kind: 'blocked',
        code: parsed.code || 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: parsed.error,
        absDriver: directAbs,
        effectiveRuntime: runtime || null,
        driverPreArgs: [],
        driverExtraArgs: [],
        polyglotSpec: null,
      };
    }
    if (parsed?.kind === 'polyglot') {
      return {
        kind: 'polyglot',
        absDriver: null,
        effectiveRuntime: runtime || parsed.runtime,
        driverPreArgs: [],
        driverExtraArgs: [],
        polyglotSpec: parsed,
      };
    }
    if (parsed?.kind === 'node-script') {
      if (parsed.preArgs.includes('--test') && /[*?[\]{}]/.test(parsed.script)) {
        return {
          kind: 'polyglot',
          absDriver: null,
          effectiveRuntime: runtime || 'node',
          driverPreArgs: [],
          driverExtraArgs: [],
          polyglotSpec: {
            kind: 'polyglot',
            runtime: 'node',
            bin: 'node',
            command: 'node',
            args: [...parsed.preArgs, parsed.script, ...parsed.args],
          },
        };
      }
      const candidateAbs = path.isAbsolute(parsed.script)
        ? path.resolve(parsed.script)
        : path.resolve(resolvedRepo, parsed.script);
      return {
        kind: 'script',
        absDriver: candidateAbs,
        effectiveRuntime: runtime || 'node',
        driverPreArgs: parsed.preArgs,
        driverExtraArgs: parsed.args,
        polyglotSpec: null,
      };
    }
  }

  if (contractDriver.error) {
    const tokens = trimmed.split(/\s+/);
    const parsed = parseSafeCommandForm(tokens);
    return {
      kind: 'blocked',
      code: parsed?.code || 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: parsed?.error || contractDriver.error,
      absDriver: directAbs,
      effectiveRuntime: runtime || null,
      driverPreArgs: [],
      driverExtraArgs: [],
      polyglotSpec: null,
    };
  }

  if (contractDriver.driverPath) {
    const candidateAbs = path.isAbsolute(contractDriver.driverPath)
      ? path.resolve(contractDriver.driverPath)
      : path.resolve(resolvedRepo, contractDriver.driverPath);
    return {
      kind: 'script',
      absDriver: candidateAbs,
      effectiveRuntime: runtime || contractDriver.runtime || null,
      driverPreArgs: [],
      driverExtraArgs: contractDriver.driverArgs || [],
      polyglotSpec: null,
    };
  }

  return {
    kind: 'script',
    absDriver: directAbs,
    effectiveRuntime: runtime || null,
    driverPreArgs: [],
    driverExtraArgs: [],
    polyglotSpec: null,
  };
}

export function prepareProbeWorkspace(gitRoot, resolvedRepo, absDriver = null) {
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
    const relRepoFromGit = path.relative(realGitRoot, realResolvedRepo);
    const repoInsideGit = !relRepoFromGit.startsWith('..') && !path.isAbsolute(relRepoFromGit);
    const tmpCwd = repoInsideGit && relRepoFromGit ? path.join(tmpWorkspace, relRepoFromGit) : tmpWorkspace;
    let probeDriver = null;
    if (absDriver) {
      const realAbsDriver = safeReal(absDriver);
      const relDriverFromGit = path.relative(realGitRoot, realAbsDriver);
      const driverInsideGit = !relDriverFromGit.startsWith('..') && !path.isAbsolute(relDriverFromGit);
      probeDriver = driverInsideGit ? path.join(tmpWorkspace, relDriverFromGit) : absDriver;
    }
    return { tmpWorkspace, tmpCwd, probeDriver };
  } catch (err) {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    throw err;
  }
}
