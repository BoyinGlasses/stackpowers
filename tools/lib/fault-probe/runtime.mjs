import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolvePolyglotInvocation } from '../verifier/command-form.mjs';

export const CRASH_PATTERNS = [
  /\bSyntaxError\b/,
  /\bReferenceError\b/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bCannot find module\b/,
  /\bCannot find package\b/,
  /\bImportError\b/,
  /\bModuleNotFoundError\b/,
  /\bIndentationError\b/,
  /\bNameError:\s+name\b/,
  /\bcannot find package\b/,
  /\bundefined:\s+[A-Za-z_]/,
  /\berror\[E\d{4}\]/,
  /\bcannot use\b/,
  /\bmismatched types\b/,
  /\bexpected\s+[^\r\n]*,\s*found\b/,
  /\bTS\d{4}:/,
  /\bsyntax error:/i,
  /\bundeclared name:/,
];

export function probeBinaryAvailable(bin, args = ['--version']) {
  try {
    const res = spawnSync(bin, args, { encoding: 'utf8', shell: false, timeout: 4000 });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

export function resolveRuntimeInvocation(driverPath, { runtime = null, preArgs = [], extraArgs = [] } = {}) {
  const ext = path.extname(driverPath).toLowerCase();
  const effectiveRuntime =
    runtime ||
    (ext === '.mjs' || ext === '.js' || ext === '.cjs'
      ? 'node'
      : ext === '.py'
        ? 'python'
        : ext === '.go'
          ? 'go'
          : ext === '.ps1'
            ? 'pwsh'
            : ext === '.sh'
              ? 'sh'
              : 'exec');

  if (effectiveRuntime === 'node') {
    return { ok: true, runtime: 'node', command: process.execPath, args: [...preArgs, driverPath, ...extraArgs] };
  }

  if (effectiveRuntime === 'python') {
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      if (probeBinaryAvailable(candidate, ['--version'])) {
        return { ok: true, runtime: 'python', command: candidate, args: [...preArgs, driverPath, ...extraArgs] };
      }
    }
    return {
      ok: false,
      runtime: 'python',
      error: 'Python runtime unavailable on PATH (E10)',
    };
  }

  if (effectiveRuntime === 'go') {
    if (!probeBinaryAvailable('go', ['version'])) {
      return { ok: false, runtime: 'go', error: 'Go runtime unavailable on PATH (E10)' };
    }
    return { ok: true, runtime: 'go', command: 'go', args: ['run', ...preArgs, driverPath, ...extraArgs] };
  }

  if (effectiveRuntime === 'cargo') {
    if (!probeBinaryAvailable('cargo', ['--version'])) {
      return { ok: false, runtime: 'cargo', error: 'Cargo runtime unavailable on PATH (E10)' };
    }
    return { ok: true, runtime: 'cargo', command: 'cargo', args: ['test', ...preArgs, ...extraArgs] };
  }

  if (effectiveRuntime === 'pwsh') {
    const bin = probeBinaryAvailable('pwsh', ['-Version'])
      ? 'pwsh'
      : process.platform === 'win32' && probeBinaryAvailable('powershell.exe', ['-Command', '$PSVersionTable.PSVersion'])
        ? 'powershell.exe'
        : null;
    if (!bin) return { ok: false, runtime: 'pwsh', error: 'PowerShell runtime unavailable on PATH (E10)' };
    return { ok: true, runtime: 'pwsh', command: bin, args: ['-NoProfile', ...preArgs, '-File', driverPath, ...extraArgs] };
  }

  if (effectiveRuntime === 'sh') {
    if (!probeBinaryAvailable('sh', ['-c', 'exit 0'])) {
      return { ok: false, runtime: 'sh', error: 'POSIX sh runtime unavailable on PATH (E10)' };
    }
    return { ok: true, runtime: 'sh', command: 'sh', args: [...preArgs, driverPath, ...extraArgs] };
  }

  return { ok: true, runtime: 'exec', command: driverPath, args: [...preArgs, ...extraArgs] };
}

export function parseCommandFormDriver(rawDriver) {
  const trimmed = String(rawDriver || '').trim();
  if (!trimmed || /[\0\r\n;&|<>`$]/.test(trimmed)) return null;
  const tokens = [];
  let cur = '';
  let quote = null;
  let inToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote) return null;
  if (inToken) tokens.push(cur);
  if (tokens.length < 2) return null;

  let cmdRt = null;
  let idx = 1;
  if (tokens[0] === 'go' && tokens[1] === 'run') {
    cmdRt = 'go';
    idx = 2;
  } else if (tokens[0] === 'node') {
    cmdRt = 'node';
  } else if (/^python3?$/.test(tokens[0])) {
    cmdRt = 'python';
  } else if (tokens[0] === 'sh') {
    cmdRt = 'sh';
  } else if (tokens[0] === 'pwsh') {
    cmdRt = 'pwsh';
  } else {
    return null;
  }

  const preArgs = [];
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const flag = tokens[idx];
    if (/^(?:-e|--eval|-p|--print|-r|--require|--import|--loader|--experimental-loader|--test-global-setup|-c|-m|-command|-encodedcommand|-enc)(?:=|$)/i.test(flag)) {
      return null;
    }
    preArgs.push(flag);
    idx++;
  }
  if (idx >= tokens.length || !tokens[idx]) return null;
  const extraArgs = tokens.slice(idx + 1);
  // Multi-file `node --test a.mjs b.mjs` is a polyglot test suite, not a single-file script.
  if (cmdRt === 'node' && preArgs.includes('--test') && extraArgs.length > 0) return null;
  return {
    runtime: cmdRt,
    preArgs,
    target: tokens[idx],
    extraArgs,
  };
}

export function resolveProbeInvocation({ driverSpec, probeDriver = null, baseDir, env, extraArgs = [] }) {
  if (driverSpec?.kind === 'polyglot') {
    const parsed =
      extraArgs.length > 0
        ? { ...driverSpec.polyglotSpec, args: [...driverSpec.polyglotSpec.args, ...extraArgs] }
        : driverSpec.polyglotSpec;
    return resolvePolyglotInvocation(parsed, { baseDir, env });
  }
  return resolveRuntimeInvocation(probeDriver || driverSpec.absDriver, {
    runtime: driverSpec.effectiveRuntime,
    preArgs: driverSpec.driverPreArgs,
    extraArgs: [...(driverSpec.driverExtraArgs || []), ...extraArgs],
  });
}

export function isCrashOutput(outputText) {
  return CRASH_PATTERNS.some((re) => re.test(outputText));
}

const PROBE_SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'NODE_ENV',
  'LANG',
  'PATHEXT',
  'COMSPEC',
  'TZ',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
]);

function isAllowedProbeEnvKey(key) {
  const upper = String(key || '').toUpperCase();
  return PROBE_SAFE_ENV_KEYS.has(upper) || upper.startsWith('LC_');
}

export function buildProbeEnv(extra = {}, baseEnv = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (!isAllowedProbeEnvKey(k)) continue;
    env[k] = v;
  }
  Object.assign(env, { PYTHONDONTWRITEBYTECODE: '1' }, extra);
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  return env;
}

export function runNegativeControlProbe({
  resolvedRepo,
  driverSpec,
  negativeControlPath,
  unauthorizedProbe,
  timeoutMs,
}) {
  let absNeg = null;
  const extraArgs = [];
  const env = buildProbeEnv();
  if (negativeControlPath) {
    absNeg = path.isAbsolute(negativeControlPath)
      ? path.resolve(negativeControlPath)
      : path.resolve(resolvedRepo, negativeControlPath);
    if (!fs.existsSync(absNeg) || !fs.statSync(absNeg).isFile()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        mode: 'negative-control',
        code: 'NEGATIVE_CONTROL_NOT_FOUND',
        error: `Negative control file not found: ${negativeControlPath}`,
      };
    }
    if (driverSpec.kind === 'script' && driverSpec.absDriver) {
      let relNeg = path.relative(path.dirname(driverSpec.absDriver), absNeg).replace(/\\/g, '/');
      if (!relNeg.startsWith('.')) relNeg = `./${relNeg}`;
      extraArgs.push(relNeg);
    }
    env.SP_NEGATIVE_CONTROL_PATH = absNeg;
  }
  if (unauthorizedProbe) env.SP_UNAUTHORIZED_PROBE = '1';
  if (!negativeControlPath && !unauthorizedProbe) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: 'negative-control',
      code: 'MISSING_NEGATIVE_INPUT',
      error: 'negative-control mode requires --negative-control <path> or --unauthorized-probe',
    };
  }

  const negInv = resolveProbeInvocation({ driverSpec, baseDir: resolvedRepo, env, extraArgs });
  if (!negInv.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: 'negative-control',
      code: 'E10_RUNTIME_UNAVAILABLE',
      runtime: negInv.runtime,
      error: negInv.error,
    };
  }
  const negProc = spawnSync(negInv.command, negInv.args, {
    cwd: resolvedRepo,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  const combinedOut = `${negProc.stdout || ''}\n${negProc.stderr || ''}`;
  if (negProc.status === 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'negative-control',
      code: unauthorizedProbe ? 'E20_UNPROVEN_GUARD' : 'E05_TAUTOLOGICAL_VERIFIER',
      fault_caught: false,
      error: unauthorizedProbe
        ? 'Verifier exited 0 under unauthorized-actor probe (E20 guard unproven)'
        : 'Verifier exited 0 against negative control (tautological verifier)',
    };
  }
  if (isCrashOutput(combinedOut)) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'negative-control',
      code: 'E05_INVALID_RED_CRASH',
      fault_caught: false,
      error: 'Negative control crashed with syntax/import/reference error instead of clean assertion failure',
    };
  }
  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    mode: 'negative-control',
    runtime: negInv.runtime,
    fault_caught: true,
    negative_exit_status: negProc.status,
  };
}
