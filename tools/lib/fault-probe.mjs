import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  isExemptStatePath,
  isTestOrVerifierFile,
  normalizePosix,
  parseUnifiedDiff,
  readGitFileAtRef,
  resolveGitWorktreeRoot,
  verifyGitRef,
} from './diff-core.mjs';

const CRASH_PATTERNS = [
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

function probeBinaryAvailable(bin, args = ['--version']) {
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

function parseCommandFormDriver(rawDriver) {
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
    if (/^(?:-e|--eval|-p|--print|-c|-m|-command|-encodedcommand|-enc)(?:=|$)/i.test(flag)) {
      return null;
    }
    preArgs.push(flag);
    idx++;
  }
  if (idx >= tokens.length || !tokens[idx]) return null;
  return {
    runtime: cmdRt,
    preArgs,
    target: tokens[idx],
    extraArgs: tokens.slice(idx + 1),
  };
}

const COPY_EXCLUDED_DIRS = new Set([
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

function copyWorkspaceTree(srcDir, dstDir) {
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

function isCrashOutput(outputText) {
  return CRASH_PATTERNS.some((re) => re.test(outputText));
}

function isProbeTestSupportFile(filePath = '') {
  if (isTestOrVerifierFile(filePath)) return true;
  const norm = normalizePosix(filePath);
  if (!norm) return false;
  return (
    /(?:^|\/)(?:test[-_]?(?:utils?|helpers?)|testing)\//i.test(norm) ||
    /(?:^|\/)(?:conftest\.py|(?:[^/]*[-_.])?test[-_.]helpers?\.[^/]+)$/i.test(norm)
  );
}

function maskLineForMutation(line, { isPy = false, isGo = false, isRust = false, inBlockComment = false } = {}) {
  const noComments = [];
  const codeOnly = [];
  let inBlock = inBlockComment;
  let quote = null;
  let inRegex = false;
  let inRegexClass = false;
  let i = 0;

  const prevNonSpaceCode = () => {
    for (let j = codeOnly.length - 1; j >= 0; j--) {
      if (!/\s/.test(codeOnly[j])) return codeOnly[j];
    }
    return '';
  };

  while (i < line.length) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (inBlock) {
      if (ch === '*' && next === '/') {
        noComments.push(' ', ' ');
        codeOnly.push(' ', ' ');
        inBlock = false;
        i += 2;
      } else {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      continue;
    }

    if (quote) {
      noComments.push(ch);
      codeOnly.push(' ');
      if (ch === '\\' && !(isGo && quote === '`') && i + 1 < line.length) {
        noComments.push(next);
        codeOnly.push(' ');
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (inRegex) {
      noComments.push(ch);
      codeOnly.push(' ');
      if (ch === '\\' && i + 1 < line.length) {
        noComments.push(next);
        codeOnly.push(' ');
        i += 2;
        continue;
      }
      if (ch === '[') {
        inRegexClass = true;
      } else if (ch === ']') {
        inRegexClass = false;
      } else if (ch === '/' && !inRegexClass) {
        inRegex = false;
      }
      i++;
      continue;
    }

    // Line comments
    if (isPy && ch === '#') {
      while (i < line.length) {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      break;
    }
    if (!isPy && ch === '/' && next === '/') {
      while (i < line.length) {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      break;
    }

    // Block comments
    if (!isPy && ch === '/' && next === '*') {
      noComments.push(' ', ' ');
      codeOnly.push(' ', ' ');
      inBlock = true;
      i += 2;
      continue;
    }

    // String / char literals
    if (ch === '"' || ch === "'" || (!isPy && ch === '`')) {
      if (isRust && ch === "'") {
        // Distinguish Rust char literal ('a', '\n') from lifetime annotation ('a, 'static)
        const charLit = line.slice(i).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/);
        if (charLit) {
          for (let k = 0; k < charLit[0].length; k++) {
            noComments.push(line[i + k]);
            codeOnly.push(' ');
          }
          i += charLit[0].length;
          continue;
        }
        noComments.push(ch);
        codeOnly.push(ch);
        i++;
        continue;
      }
      quote = ch;
      noComments.push(ch);
      codeOnly.push(' ');
      i++;
      continue;
    }

    // JS/TS regex literal (only when preceded by operator/delimiter/start and closed on same line)
    if (!isPy && !isGo && !isRust && ch === '/') {
      const prev = prevNonSpaceCode();
      const canStartRegex =
        prev === '' ||
        '=([,:!?&|{};~+-*%^<>'.includes(prev) ||
        /\b(?:return|case|typeof|void|in|of|throw|new)\s*$/.test(codeOnly.join(''));
      if (canStartRegex) {
        let closeIdx = -1;
        let cls = false;
        for (let k = i + 1; k < line.length; k++) {
          if (line[k] === '\\') {
            k++;
            continue;
          }
          if (line[k] === '[') cls = true;
          else if (line[k] === ']') cls = false;
          else if (line[k] === '/' && !cls) {
            closeIdx = k;
            break;
          }
        }
        if (closeIdx !== -1) {
          inRegex = true;
          inRegexClass = false;
          noComments.push(ch);
          codeOnly.push(' ');
          i++;
          continue;
        }
      }
    }

    noComments.push(ch);
    codeOnly.push(ch);
    i++;
  }

  return {
    noComments: noComments.join(''),
    codeOnly: codeOnly.join(''),
    endInBlockComment: inBlock,
  };
}

export function mutateProductContent(content, filePath = '', hunks = []) {
  const lines = content.split(/\r?\n/);
  const isPy = /\.py$/i.test(filePath);
  const isGo = /\.go$/i.test(filePath);
  const isRust = /\.rs$/i.test(filePath);

  const hunkLines = new Set();
  for (const h of Array.isArray(hunks) ? hunks : []) {
    if (Array.isArray(h?.modifiedNewLines)) {
      for (const ln of h.modifiedNewLines) {
        if (Number.isInteger(ln) && ln >= 1 && ln <= lines.length) hunkLines.add(ln - 1);
      }
    }
  }

  // Precompute per-line comment/string masks so block comments stay tracked accurately across lines
  const maskedLines = [];
  let inBlockComment = false;
  for (const line of lines) {
    const masked = maskLineForMutation(line, { isPy, isGo, isRust, inBlockComment });
    maskedLines.push(masked);
    inBlockComment = masked.endInBlockComment;
  }

  const replacements = [
    ...(isPy
      ? [[/\braise\s+\w+(?:\([^)]*\))?/, 'pass', 'deny-neutralize', true]]
      : isGo
        ? [[/\bhttp\.Status(?:Unauthorized|Forbidden)\b/, 'http.StatusOK', 'deny-neutralize', false]]
        : isRust
          ? [[/\breturn\s+Err\s*\([^)]+\)/, '()', 'deny-neutralize', true]]
          : [[/\bthrow\s+new\s+\w+\([^)]*\)/, 'void 0', 'deny-neutralize', true]]),
    [/\breturn\s+true\b/, 'return false', 'logic-flip', false],
    [/\breturn\s+false\b/, 'return true', 'deny-neutralize', false],
    ...(isPy
      ? [
          [/\breturn\s+True\b/, 'return False', 'logic-flip', false],
          [/\breturn\s+False\b/, 'return True', 'deny-neutralize', false],
        ]
      : []),
    [/===/, '!==', 'logic-flip', false],
    [/!==/, '===', 'logic-flip', false],
    [/==/, '!=', 'logic-flip', false],
    [/!=/, '==', 'logic-flip', false],
    [/>=/, '<', 'logic-flip', false],
    [/<=/, '>', 'logic-flip', false],
    [/\+\+/, '--', 'logic-flip', false],
    [/\+=/, '-=', 'logic-flip', false],
    [/(?<!\+)\+(?![+=])/, '-', 'logic-flip', false],
    [/(?:(?<=[\w)\]]\s+)(?<!\*)\*(?!\*)(?=\s+[\w(\[])|(?<=[\w)\]])(?<!\*)\*(?!\*)(?=[\w(\[]))/, '/', 'logic-flip', false],
    [/\b(\d+\.\d+)\b/, (_, f) => String(Number(f) + 97.5), 'logic-flip', false],
    [/\breturn\s+(['"`])([^'"`]+)\1/, (_, q) => `return ${q}__sp_fault_probe__${q}`, 'logic-flip', true],
    [/\breturn\s+(\d+)\b/, (_, n) => `return ${Number(n) + 997}`, 'logic-flip', false],
    ...(!isRust
      ? [
          [
            /\breturn\s+([A-Za-z_$][\w$]*)\s*([;}]|$)/,
            (_, _id, tail) => (isPy ? 'return None' : isGo ? `return nil${tail}` : `return null${tail}`),
            'logic-flip',
            false,
          ],
        ]
      : []),
  ];

  const collectForIndices = (indices) => {
    const out = [];
    for (const idx of indices) {
      const line = lines[idx];
      const { noComments, codeOnly } = maskedLines[idx];
      const trimmed = noComments.trim();
      if (!trimmed || /^(?:import|from|package|use\s+|export\s+\{)/.test(trimmed)) {
        continue;
      }
      for (const [pattern, replacement, tag, allowInString] of replacements) {
        const searchStr = allowInString ? noComments : codeOnly;
        const match = pattern.exec(searchStr);
        if (match) {
          const replacementText = typeof replacement === 'function' ? replacement(...match) : replacement;
          const mutatedLine = line.slice(0, match.index) + replacementText + line.slice(match.index + match[0].length);
          if (mutatedLine !== line) {
            const nextLines = [...lines];
            nextLines[idx] = mutatedLine;
            out.push({ line: idx + 1, tag, mutatedContent: nextLines.join('\n') });
            break;
          }
        }
      }
      if (out.length >= 4) break;
    }
    return out;
  };

  if (hunkLines.size > 0) {
    const orderedHunkIdx = [...hunkLines].sort((a, b) => a - b);
    const hunkVariants = collectForIndices(orderedHunkIdx);
    if (hunkVariants.length > 0) return hunkVariants;
  }

  return collectForIndices(lines.map((_, idx) => idx));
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

export function runFaultProbe({
  repoDir = null,
  driverPath = null,
  runtime = null,
  mode = 'auto',
  route = null,
  base = 'HEAD~1',
  negativeControlPath = null,
  unauthorizedProbe = false,
  contract = null,
  timeoutMs = 30000,
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'REPO_NOT_FOUND',
      error: `Repository directory does not exist: ${repoDir || resolvedRepo}`,
    };
  }

  const effectiveDriver =
    (typeof driverPath === 'string' && driverPath.trim()) ||
    (typeof contract?.verification === 'object' && contract.verification?.driver) ||
    null;

  if (!effectiveDriver) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'DRIVER_MISSING',
      error: 'fault-probe requires --driver <path> (or contract.verification.driver)',
    };
  }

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
  if (!fs.existsSync(absDriver) || !fs.statSync(absDriver).isFile()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'DRIVER_NOT_FOUND',
      error: `Driver file not found: ${effectiveDriver}`,
    };
  }

  let effectiveMode = mode;
  if (!effectiveMode || effectiveMode === 'auto') {
    if (negativeControlPath || unauthorizedProbe) {
      effectiveMode = 'negative-control';
    } else if (route === 'bug-fix') {
      effectiveMode = 'base-red';
    } else {
      effectiveMode = 'hunk-revert';
    }
  }

  if (!new Set(['base-red', 'negative-control', 'hunk-revert']).has(effectiveMode)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'INVALID_MODE',
      error: `Invalid --mode "${effectiveMode}": expected base-red|negative-control|hunk-revert|auto`,
    };
  }

  // First verify runtime availability & positive HEAD pass
  const headInv = resolveRuntimeInvocation(absDriver, {
    runtime: effectiveRuntime,
    preArgs: driverPreArgs,
    extraArgs: driverExtraArgs,
  });
  if (!headInv.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_RUNTIME_UNAVAILABLE',
      runtime: headInv.runtime,
      error: headInv.error,
    };
  }

  const posProc = spawnSync(headInv.command, headInv.args, {
    cwd: resolvedRepo,
    env: buildProbeEnv(),
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  if (posProc.error) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_SPAWN_ERROR',
      error: posProc.error.message,
    };
  }
  if (posProc.status !== 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: effectiveMode,
      code: 'HEAD_VERIFIER_FAILED',
      error: `Positive verifier failed on current HEAD (exit ${posProc.status}) before fault probing`,
      stdout: String(posProc.stdout || '').trim(),
      stderr: String(posProc.stderr || '').trim(),
    };
  }

  // Mode 1: negative-control / E20 unauthorized-actor probe
  if (effectiveMode === 'negative-control') {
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
          mode: effectiveMode,
          code: 'NEGATIVE_CONTROL_NOT_FOUND',
          error: `Negative control file not found: ${negativeControlPath}`,
        };
      }
      let relNeg = path.relative(path.dirname(absDriver), absNeg).replace(/\\/g, '/');
      if (!relNeg.startsWith('.')) relNeg = `./${relNeg}`;
      extraArgs.push(relNeg);
      env.SP_NEGATIVE_CONTROL_PATH = absNeg;
    }
    if (unauthorizedProbe) {
      env.SP_UNAUTHORIZED_PROBE = '1';
    }
    if (!negativeControlPath && !unauthorizedProbe) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        mode: effectiveMode,
        code: 'MISSING_NEGATIVE_INPUT',
        error: 'negative-control mode requires --negative-control <path> or --unauthorized-probe',
      };
    }

    const negInv = resolveRuntimeInvocation(absDriver, {
      runtime: effectiveRuntime,
      preArgs: driverPreArgs,
      extraArgs: [...driverExtraArgs, ...extraArgs],
    });
    const negProc = spawnSync(negInv.command, negInv.args, {
      cwd: resolvedRepo,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
    });
    const combinedOut = `${negProc.stdout || ''}\n${negProc.stderr || ''}`;
    if (negProc.status === 0) {
      const failCode = unauthorizedProbe ? 'E20_UNPROVEN_GUARD' : 'E05_TAUTOLOGICAL_VERIFIER';
      return {
        ok: false,
        verdict: 'FAIL',
        exitCode: 1,
        mode: effectiveMode,
        code: failCode,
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
        mode: effectiveMode,
        code: 'E05_INVALID_RED_CRASH',
        fault_caught: false,
        error: 'Negative control crashed with syntax/import/reference error instead of clean assertion failure',
      };
    }
    return {
      ok: true,
      verdict: 'PASS',
      exitCode: 0,
      mode: effectiveMode,
      runtime: negInv.runtime,
      fault_caught: true,
      negative_exit_status: negProc.status,
    };
  }

  // Modes requiring git history: base-red & hunk-revert
  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  if (!gitRoot) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'NOT_A_GIT_REPO',
      error: `${effectiveMode} requires a git repository with base commit "${base}"`,
    };
  }
  const baseCheck = verifyGitRef(gitRoot, base);
  if (!baseCheck.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'INVALID_BASE_REF',
      error: baseCheck.error,
    };
  }

  let diffText = '';
  try {
    diffText = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', base, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    if (!diffText.trim()) {
      diffText = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });
    }
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'GIT_DIFF_FAILED',
      error: err.message,
    };
  }

  const parsedDiff = parseUnifiedDiff(diffText);
  const productFiles = parsedDiff.filter(
    (f) => !isProbeTestSupportFile(f.file) && !isExemptStatePath(f.file, contract || {}),
  );

  if (productFiles.length === 0) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'NO_PRODUCT_DIFF',
      error: `No changed non-test product files found between ${base} and HEAD`,
    };
  }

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

    // Mode 2: base-red (bug-fix)
    if (effectiveMode === 'base-red') {
      for (const pf of productFiles) {
        const targetAbs = path.join(tmpWorkspace, pf.file);
        if (pf.status === 'added') {
          fs.rmSync(targetAbs, { force: true });
        } else {
          const oldRel = pf.oldFile || pf.renameFrom || pf.file;
          if (oldRel !== pf.file) {
            fs.rmSync(targetAbs, { force: true });
          }
          const restoreAbs = path.join(tmpWorkspace, oldRel);
          const oldContent = readGitFileAtRef(gitRoot, base, oldRel);
          if (oldContent !== null) {
            fs.mkdirSync(path.dirname(restoreAbs), { recursive: true });
            fs.writeFileSync(restoreAbs, oldContent, 'utf8');
          }
        }
      }

      const baseInv = resolveRuntimeInvocation(probeDriver, {
        runtime: effectiveRuntime,
        preArgs: driverPreArgs,
        extraArgs: driverExtraArgs,
      });
      const baseProc = spawnSync(baseInv.command, baseInv.args, {
        cwd: tmpCwd,
        env: buildProbeEnv(),
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
      });
      const combined = `${baseProc.stdout || ''}\n${baseProc.stderr || ''}`;

      if (baseProc.status === 0) {
        return {
          ok: false,
          verdict: 'FAIL',
          exitCode: 1,
          mode: 'base-red',
          code: 'E05_TAUTOLOGICAL_VERIFIER',
          red_on_base: false,
          error: `Verifier exited 0 on unfixed base (${base}) — test does not falsify the bug`,
        };
      }

      if (isCrashOutput(combined)) {
        return {
          ok: false,
          verdict: 'FAIL',
          exitCode: 1,
          mode: 'base-red',
          code: 'E05_INVALID_RED_CRASH',
          red_on_base: false,
          crash_rejected: true,
          error: 'Verifier failed on base due to syntax/import/reference crash rather than behavioral assertion',
          observed: combined.trim().slice(0, 500),
        };
      }

      return {
        ok: true,
        verdict: 'PASS',
        exitCode: 0,
        mode: 'base-red',
        runtime: baseInv.runtime,
        red_on_base: true,
        crash_rejected: false,
        base_exit_status: baseProc.status,
        probed_files: productFiles.map((f) => f.file),
      };
    }

    // Mode 3: hunk-revert / fault-mutation (feature, refactor, performance, E20 auth-guard)
    const isAuthSurface = productFiles.some((f) => /(?:auth|acl|perm|role|tenant|guard|admin)/i.test(f.file));
    let probesAttempted = 0;
    let probesCaught = 0;
    let probesCrashed = 0;
    let lastCrashOutput = '';
    let denyProbesAttempted = 0;
    let denyProbesCaught = 0;

    for (const pf of productFiles) {
      const targetAbs = path.join(tmpWorkspace, pf.file);
      if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) continue;
      const originalText = fs.readFileSync(targetAbs, 'utf8');
      const fileIsAuth = /(?:auth|acl|perm|role|tenant|guard|admin)/i.test(pf.file);

      const candidates = [];
      for (const mut of mutateProductContent(originalText, pf.file, pf.hunks)) {
        candidates.push({ kind: `line-${mut.line}-mutation`, tag: mut.tag, content: mut.mutatedContent });
      }
      if (candidates.length === 0 && pf.status === 'modified') {
        const baseText = readGitFileAtRef(gitRoot, base, pf.oldFile || pf.file);
        if (baseText !== null && baseText !== originalText) {
          candidates.push({ kind: 'base-revert', tag: 'base-revert', content: baseText });
        }
      }

      for (const cand of candidates) {
        fs.writeFileSync(targetAbs, cand.content, 'utf8');
        const inv = resolveRuntimeInvocation(probeDriver, {
          runtime: effectiveRuntime,
          preArgs: driverPreArgs,
          extraArgs: driverExtraArgs,
        });
        const proc = spawnSync(inv.command, inv.args, {
          cwd: tmpCwd,
          env: buildProbeEnv(),
          encoding: 'utf8',
          shell: false,
          timeout: timeoutMs,
        });
        fs.writeFileSync(targetAbs, originalText, 'utf8');

        const out = `${proc.stdout || ''}\n${proc.stderr || ''}`;
        const crashed = proc.status !== 0 && isCrashOutput(out);
        if (cand.kind === 'base-revert' && crashed) {
          continue;
        }
        probesAttempted++;
        if (crashed) {
          probesCrashed++;
          lastCrashOutput = out.trim().slice(0, 500);
        }
        const caught = proc.status !== 0 && !crashed;
        if (fileIsAuth && cand.tag === 'deny-neutralize') {
          denyProbesAttempted++;
          if (caught) denyProbesCaught++;
        }
        if (caught) {
          probesCaught++;
          if (!fileIsAuth || denyProbesCaught > 0) break;
        }
      }
    }

    if (isAuthSurface && denyProbesAttempted > 0 && denyProbesCaught === 0) {
      return {
        ok: false,
        verdict: 'FAIL',
        exitCode: 1,
        mode: 'hunk-revert',
        code: 'E20_UNPROVEN_GUARD',
        fault_caught: false,
        probes_attempted: probesAttempted,
        probes_caught: probesCaught,
        error: 'Auth deny-guard neutralization stayed green (exit 0) — verifier never exercises unauthorized denial (E20)',
      };
    }

    if (probesAttempted > 0 && probesCaught === 0 && probesCrashed === probesAttempted) {
      return {
        ok: false,
        verdict: 'FAIL',
        exitCode: 1,
        mode: 'hunk-revert',
        code: 'E05_INVALID_RED_CRASH',
        fault_caught: false,
        crash_rejected: true,
        probes_attempted: probesAttempted,
        probes_caught: 0,
        error: 'All fault-probe mutations crashed with compile/syntax/import error instead of behavioral assertion failure',
        observed: lastCrashOutput,
      };
    }

    if (probesAttempted === 0 || probesCaught === 0) {
      const failCode = isAuthSurface ? 'E20_UNPROVEN_GUARD' : 'E05_TAUTOLOGICAL_VERIFIER';
      return {
        ok: false,
        verdict: 'FAIL',
        exitCode: 1,
        mode: 'hunk-revert',
        code: failCode,
        fault_caught: false,
        probes_attempted: probesAttempted,
        probes_caught: probesCaught,
        error: `Verifier stayed green (exit 0) across ${probesAttempted} product fault/hunk-revert probe(s)`,
      };
    }

    return {
      ok: true,
      verdict: 'PASS',
      exitCode: 0,
      mode: 'hunk-revert',
      runtime: headInv.runtime,
      fault_caught: true,
      probes_attempted: probesAttempted,
      probes_caught: probesCaught,
      probed_files: productFiles.map((f) => f.file),
    };
  } finally {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }
}
