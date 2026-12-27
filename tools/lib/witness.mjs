import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Execution witness integrity & cooperative-guardrail scope:
 * - Deterministic `sha256:<hex>` mode (default when no HMAC key is configured)
 *   binds canonical receipt fields to deter accidental/naive receipt tampering
 *   while preserving portable CI and cross-host receipt verification. Any actor
 *   with access to the receipt fields can recompute an unkeyed SHA-256 digest.
 * - Session / out-of-repo HMAC mode (`hmac-sha256:<hex>`) activates when a key
 *   is provided via `SP_WITNESS_KEY`, `SP_WITNESS_KEY_FILE`, or the out-of-repo
 *   user key file `<homedir>/.stackpowers/witness.key`. Under active HMAC mode,
 *   unkeyed `sha256:` witnesses and wrong-key/tampered witnesses are rejected.
 *   This is a cooperative guardrail (not hardware/OS enclave attestation): any
 *   process sharing the same env/filesystem privilege boundary as the key file
 *   can read the secret, while a repo-confined agent without access to the
 *   out-of-repo secret cannot forge a valid HMAC witness.
 */
const SHA256_WITNESS_RE = /^sha256:[a-f0-9]{64}$/;
const HMAC_WITNESS_RE = /^hmac-sha256:[a-f0-9]{64}$/;
const BARE_POLYGLOT_RE = /^(?:pytest|vitest|jest|deno)$/;
const PYTHON_BIN_RE = /^(?:python|python3|py)$/;
const PWSH_BIN_RE = /^(?:pwsh|powershell|powershell\.exe)$/i;

function buildWitnessPayload(receipt) {
  return [
    receipt?.contract_id ?? '',
    String(receipt?.contract_revision ?? ''),
    receipt?.artifact?.identity ?? '',
    receipt?.command ?? '',
    String(receipt?.exit_status ?? ''),
    receipt?.blob_sha256 ?? '',
  ].join('|');
}

function readWitnessKeyFile(filePath, { source, required = false } = {}) {
  const resolved = path.resolve(filePath);
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    if (required) {
      return { key: null, source, error: `Witness key file does not exist: ${resolved}` };
    }
    return { key: null, source: null, error: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { key: null, source, error: `Witness key file must be a regular non-symlink file: ${resolved}` };
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8').trim();
  } catch (err) {
    return { key: null, source, error: `Unable to read witness key file (${resolved}): ${err.message}` };
  }
  if (!raw) {
    return { key: null, source, error: `Witness key file is empty: ${resolved}` };
  }
  return { key: raw, source, error: null };
}

export function resolveWitnessKey(options = {}) {
  const env = options?.env ?? process.env;
  if (typeof options?.key === 'string' && options.key.trim().length > 0) {
    return { key: options.key.trim(), source: 'option', error: null };
  }
  if (typeof env?.SP_WITNESS_KEY === 'string' && env.SP_WITNESS_KEY.trim().length > 0) {
    return { key: env.SP_WITNESS_KEY.trim(), source: 'env', error: null };
  }
  const explicitKeyFile =
    typeof options?.keyFile === 'string' && options.keyFile.trim().length > 0
      ? options.keyFile.trim()
      : typeof env?.SP_WITNESS_KEY_FILE === 'string' && env.SP_WITNESS_KEY_FILE.trim().length > 0
        ? env.SP_WITNESS_KEY_FILE.trim()
        : null;
  if (explicitKeyFile) {
    return readWitnessKeyFile(explicitKeyFile, { source: 'key-file', required: true });
  }
  const homeDir =
    typeof options?.homeDir === 'string' && options.homeDir.trim().length > 0
      ? options.homeDir.trim()
      : typeof env?.SP_WITNESS_HOME === 'string' && env.SP_WITNESS_HOME.trim().length > 0
        ? env.SP_WITNESS_HOME.trim()
        : os.homedir();
  if (homeDir) {
    const defaultPath = path.join(homeDir, '.stackpowers', 'witness.key');
    return readWitnessKeyFile(defaultPath, { source: 'default-key-file', required: false });
  }
  return { key: null, source: null, error: null };
}

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeExecutionWitness(receipt, options = {}) {
  const keyInfo = resolveWitnessKey(options);
  if (keyInfo.error) {
    throw new Error(keyInfo.error);
  }
  const payload = buildWitnessPayload(receipt);
  if (keyInfo.key) {
    const mac = crypto.createHmac('sha256', keyInfo.key).update(payload, 'utf8').digest('hex');
    return `hmac-sha256:${mac}`;
  }
  return `sha256:${crypto.createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

export function verifyExecutionWitness(receipt, options = {}) {
  const rawActual = receipt?.execution_witness;
  const present = typeof rawActual === 'string' && rawActual.trim().length > 0;
  const actual = present ? rawActual.trim() : null;
  const keyInfo = resolveWitnessKey(options);
  if (keyInfo.error) {
    return { present, valid: false, expected: null, actual, error: keyInfo.error };
  }
  const payload = buildWitnessPayload(receipt);
  if (keyInfo.key) {
    const expected = `hmac-sha256:${crypto.createHmac('sha256', keyInfo.key).update(payload, 'utf8').digest('hex')}`;
    const valid = Boolean(present && HMAC_WITNESS_RE.test(actual) && timingSafeEqualString(actual, expected));
    return { present, valid, expected, actual };
  }
  const expected = `sha256:${crypto.createHash('sha256').update(payload, 'utf8').digest('hex')}`;
  const valid = Boolean(present && SHA256_WITNESS_RE.test(actual) && timingSafeEqualString(actual, expected));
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
