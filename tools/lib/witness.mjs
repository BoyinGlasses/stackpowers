import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const WITNESS_RE = /^sha256:[a-f0-9]{64}$/;
const BARE_POLYGLOT_RE = /^(?:pytest|vitest|jest|deno)$/;
const PYTHON_BIN_RE = /^(?:python|python3|py)$/;
const PWSH_BIN_RE = /^(?:pwsh|powershell|powershell\.exe)$/i;

export function computeExecutionWitness(receipt) {
  const payload = [
    receipt?.contract_id ?? '',
    String(receipt?.contract_revision ?? ''),
    receipt?.artifact?.identity ?? '',
    receipt?.command ?? '',
    String(receipt?.exit_status ?? ''),
    receipt?.blob_sha256 ?? '',
  ].join('|');
  return `sha256:${crypto.createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

export function verifyExecutionWitness(receipt) {
  const expected = computeExecutionWitness(receipt);
  const rawActual = receipt?.execution_witness;
  const present = typeof rawActual === 'string' && rawActual.trim().length > 0;
  const actual = present ? rawActual.trim() : null;
  const valid = Boolean(present && WITNESS_RE.test(actual) && actual === expected);
  return { present, valid, expected, actual };
}

function tokenizeCommand(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const tokens = [];
  let cur = '';
  let quote = null;
  let inToken = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) {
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
  if (inToken) tokens.push(cur);
  return tokens;
}

function canonicalRuntimeName(rt) {
  const norm = String(rt || '').trim().toLowerCase();
  if (!norm) return null;
  if (PYTHON_BIN_RE.test(norm)) return 'python';
  if (norm === 'go run' || norm === 'go') return 'go';
  if (norm === 'node' || norm === 'nodejs') return 'node';
  if (PWSH_BIN_RE.test(norm)) return 'pwsh';
  return norm;
}

function impliedScriptRuntime(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') return 'node';
  if (ext === '.py') return 'python';
  if (ext === '.go') return 'go';
  if (ext === '.sh') return 'sh';
  if (ext === '.ps1') return 'pwsh';
  return null;
}

function parseScriptInvocation(rawCmd) {
  const tokens = tokenizeCommand(rawCmd);
  if (tokens.length < 2) return null;
  const head = tokens[0];
  let runtime = null;
  let startIdx = 1;

  if (head === 'go' && tokens[1] === 'run') {
    runtime = 'go';
    startIdx = 2;
  } else if (head === 'go') {
    if (tokens[1] === 'test') return null;
    runtime = 'go';
  } else if (head === 'node') {
    runtime = 'node';
  } else if (PYTHON_BIN_RE.test(head)) {
    if (tokens[1] === '-m' && tokens[2] === 'pytest') return null;
    runtime = 'python';
  } else if (head === 'sh') {
    runtime = 'sh';
  } else if (PWSH_BIN_RE.test(head)) {
    runtime = 'pwsh';
  } else {
    return null;
  }

  const rest = tokens.slice(startIdx);
  const scriptIdx = rest.findIndex((tok) => tok && !tok.startsWith('-'));
  if (scriptIdx === -1) return null;
  return {
    runtime,
    preArgs: rest.slice(0, scriptIdx),
    script: rest[scriptIdx],
    extraArgs: rest.slice(scriptIdx + 1),
  };
}

function normalizePolyglotCommand(rawCmd) {
  const tokens = tokenizeCommand(rawCmd);
  if (!tokens.length) return '';
  if (PYTHON_BIN_RE.test(tokens[0])) tokens[0] = 'python';
  return tokens.join(' ');
}

function matchDriverString(declaredRaw, declaredRuntime, receipt, baseDir) {
  const declared = String(declaredRaw || '').trim();
  const cmd = typeof receipt?.command === 'string' ? receipt.command.trim() : '';
  if (!declared || !cmd) return false;

  const base = baseDir ? path.resolve(baseDir) : process.cwd();
  const normToken = (tok) => String(tok || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const samePath = (a, b) => {
    if (!a || !b) return false;
    const ra = path.resolve(base, a);
    const rb = path.resolve(base, b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  };
  const sameScript = (a, b) => normToken(a) === normToken(b) || samePath(a, b);
  const recordedPath = typeof receipt?.verifier?.path === 'string' ? receipt.verifier.path.trim() : '';

  const declInv = parseScriptInvocation(declared);
  const obsInv = parseScriptInvocation(cmd);

  if (declInv) {
    if (!obsInv) return false;
    if (declInv.runtime !== obsInv.runtime) return false;
    if (declInv.preArgs.join(' ') !== obsInv.preArgs.join(' ')) return false;
    if (!sameScript(declInv.script, obsInv.script)) return false;
    if (declInv.extraArgs.join(' ') !== obsInv.extraArgs.join(' ')) return false;
    if (recordedPath && !samePath(declInv.script, recordedPath)) return false;
    return true;
  }

  const isBarePolyglot = BARE_POLYGLOT_RE.test(declared) && !fs.existsSync(path.resolve(base, declared));
  const isSingleFileDriver = !isBarePolyglot && (!/\s/.test(declared) || path.isAbsolute(declared));

  if (isSingleFileDriver) {
    if (recordedPath && !samePath(declared, recordedPath)) return false;
    if (cmd === declared || samePath(declared, cmd)) return true;
    if (obsInv) {
      const expectedRt = canonicalRuntimeName(declaredRuntime) || impliedScriptRuntime(declared);
      if (expectedRt && obsInv.runtime !== expectedRt) return false;
      return sameScript(declared, obsInv.script);
    }
    const execTokens = tokenizeCommand(cmd);
    const invokedScript =
      execTokens[0] === 'exec' && execTokens.length === 2
        ? execTokens[1]
        : execTokens.length === 1
          ? execTokens[0]
          : null;
    if (!invokedScript) return false;
    return sameScript(declared, invokedScript);
  }

  return normalizePolyglotCommand(cmd) === normalizePolyglotCommand(declared);
}

export function matchesDeclaredBlockedDriver(receipt, contract, baseDir = process.cwd()) {
  const surfaces = Array.isArray(contract?.verification?.surfaces) ? contract.verification.surfaces : [];
  if (surfaces.length > 0) {
    const surfaceId = typeof receipt?.surface_id === 'string' ? receipt.surface_id.trim() : '';
    if (!surfaceId) return false;
    const targetSurface = surfaces.find((s) => s && typeof s.id === 'string' && s.id.trim() === surfaceId);
    if (!targetSurface || typeof targetSurface.driver !== 'string' || !targetSurface.driver.trim()) {
      return false;
    }
    return matchDriverString(targetSurface.driver, targetSurface.runtime || null, receipt, baseDir);
  }

  const rawDriver = contract?.verification?.driver;
  if (typeof rawDriver !== 'string' || !rawDriver.trim()) return true;
  return matchDriverString(rawDriver, null, receipt, baseDir);
}
