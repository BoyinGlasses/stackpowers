import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createReceipt, isIgnorableUntrackedStateLine, resolveGitHead, validateReceipt } from './evidence.mjs';
import { findContractRepoRoot } from './contract-root.mjs';
import { probeGitState } from './checkpoint.mjs';
import { hasValidIntentBinding } from './contract-identity.mjs';
import { normalizePosix, pathMatchesAllowed, resolveGitWorktreeRoot, verifyGitRef } from './diff-core.mjs';
import { resolveRuntimeInvocation } from './fault-probe.mjs';
import { resolveDirectExecutableFromShim } from './trigger-lint.mjs';
import { sanitizeSecrets } from './store-lock.mjs';
import { storeBlob, tailExcerpt } from './blob-store.mjs';
import { appendTraceEvent } from './trace-ledger.mjs';
import { isReadOnlyContract } from './authority.mjs';

const SCRUB_ENV_KEY_RE = /^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|GEMINI_API_KEY$|GOOGLE_API_KEY$|DATABASE_URL$|NPM_TOKEN$|NODE_AUTH_TOKEN$|.*_SECRET$|.*_API_KEY$|.*_TOKEN$|.*_PASSWORD$|.*_PASSWD$|.*_PRIVATE_KEY$)/i;

function buildScrubbedEnv(extraEnv = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SCRUB_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...extraEnv };
}

const VALID_DRIVER_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);

function parseJsonFromStdout(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue searching earlier lines
        }
      }
    }
    return null;
  }
}

function interpretChildResult(res) {
  if (res.error) {
    return {
      verdict: 'BLOCKED',
      exitCode: 2,
      status: res.status ?? 2,
      parsedJson: null,
      detail: res.error.message,
      errorCode: res.error.code || null,
    };
  }

  const parsedJson = parseJsonFromStdout(res.stdout);
  const status = typeof res.status === 'number' ? res.status : 1;

  if (parsedJson && typeof parsedJson === 'object' && VALID_DRIVER_VERDICTS.has(parsedJson.verdict)) {
    if (parsedJson.verdict === 'INCONCLUSIVE' || parsedJson.verdict === 'BLOCKED') {
      return { verdict: parsedJson.verdict, exitCode: 2, status, parsedJson, detail: null };
    }
    if (parsedJson.verdict === 'FAIL') {
      return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: null };
    }
    if (parsedJson.verdict === 'PASS') {
      if (status === 0) return { verdict: 'PASS', exitCode: 0, status, parsedJson, detail: null };
      if (status === 2) return { verdict: 'INCONCLUSIVE', exitCode: 2, status, parsedJson, detail: 'Driver exited 2 despite PASS' };
      return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: `Driver exited ${status} despite PASS` };
    }
  }

  if (status === 2) return { verdict: 'INCONCLUSIVE', exitCode: 2, status, parsedJson, detail: null };
  if (status !== 0) return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: null };
  return { verdict: 'PASS', exitCode: 0, status, parsedJson, detail: null };
}

// Receipts record driver paths with POSIX separators so their command matches
// the contract driver on Windows, where "\" and "/" name the same path.
function posixDriverPath(p) {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

function featureDriver(feat) {
  if (typeof feat?.driver?.command === 'string' && feat.driver.command.trim()) {
    const { args = [] } = feat.driver;
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) return null;
    return {
      driverPath: posixDriverPath(path.normalize(feat.driver.command.trim())),
      runtime: feat.driver.runtime || null,
      extraArgs: args,
    };
  }
  // Support simple argv recipes only. Never run shell text or silently discard variant arguments.
  const recipe = typeof feat?.verifier_recipe === 'string' ? feat.verifier_recipe.trim() : '';
  const match = /^(?:(node|python|go run|sh|pwsh)\s+)?([\w./\\:-]+\.(?:mjs|js|cjs|py|go|sh|ps1))((?:\s+[\w./\\:=+-]+)*)$/.exec(recipe);
  if (!match) return null;
  return {
    driverPath: posixDriverPath(path.normalize(match[2])),
    runtime: match[1] === 'go run' ? 'go' : match[1] || null,
    extraArgs: match[3].trim().split(/\s+/).filter(Boolean),
  };
}

// Value-less node flags allowed before a script. A flag taking a separate
// value (e.g. --import x) would hide which token is the script.
const NODE_BOOLEAN_FLAGS = new Set([
  '--test', '--test-only', '--experimental-test-coverage', '--enable-source-maps',
  '--experimental-vm-modules', '--no-warnings', '--trace-warnings',
]);

const SHELL_META_RE = /["'`$;&|<>()\0\r\n]/;
const RAW_SHELL_RE = /^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/i;
const INLINE_EVAL_FLAG_RE = /^(?:-e|--eval|-p|--print|-c|-command|-encodedcommand|-enc)(?:=|$)/i;
const NPM_TEST_SCRIPT_RE = /^test(?:[:._-][A-Za-z0-9._-]*)?$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const POLYGLOT_URI_SCHEME_RE = /^(?:(?:data|file|https?|ftp|javascript|node):|[a-zA-Z][a-zA-Z0-9+.-]+:\/\/)/i;
const SCRIPT_DRIVER_RUNTIMES = { node: 'node', python: 'python', python3: 'python', py: 'python', sh: 'sh', pwsh: 'pwsh' };
const ALLOWED_DRIVER_PRE_FLAGS = {
  node: NODE_BOOLEAN_FLAGS,
  python: new Set(['-B', '-E', '-I', '-O', '-OO', '-s', '-S', '-u', '-v']),
  go: new Set(['-race', '-v', '-x']),
  sh: new Set(),
  pwsh: new Set(),
};

// Split argv "node [flags] <script.mjs> [args]"; anything else stays as-is.
function splitNodeCommand(tokens) {
  if (tokens[0] !== 'node') return null;
  const rest = tokens.slice(1);
  const at = rest.findIndex((tok) => !tok.startsWith('-'));
  if (at === -1 || !/\.[cm]?js$/i.test(rest[at])) return null;
  const preArgs = rest.slice(0, at);
  if (!preArgs.every((flag) => NODE_BOOLEAN_FLAGS.has(flag))) return null;
  return { preArgs, script: rest[at], args: rest.slice(at + 1) };
}

export function parseSafeCommandForm(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const head = tokens[0];
  const base = path.basename(head).toLowerCase();
  if (RAW_SHELL_RE.test(base)) {
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Command-form verifier forbids raw shell interpreter "${head}"; specify direct executable + args`,
    };
  }
  const nodeCmd = splitNodeCommand(tokens);
  if (nodeCmd) return { kind: 'node-script', ...nodeCmd };
  if (head === 'node') {
    if (tokens.slice(1).some((t) => INLINE_EVAL_FLAG_RE.test(t))) {
      return {
        blocked: true,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: 'Command-form verifier forbids inline node evaluation flags (-e/--eval/-p/--print)',
      };
    }
    return null;
  }
  if (head === 'npm') {
    if (tokens[1] === 'test' || tokens[1] === 't') {
      return { kind: 'polyglot', runtime: 'npm', bin: 'npm', command: 'npm', args: tokens.slice(1) };
    }
    if (tokens[1] === 'run' && NPM_TEST_SCRIPT_RE.test(tokens[2] || '')) {
      return { kind: 'polyglot', runtime: 'npm', bin: 'npm', command: 'npm', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form npm verifier only allows "npm test", "npm t", or "npm run test..."',
    };
  }
  if (head === 'npx') {
    if (tokens[1] === 'vitest') {
      return { kind: 'polyglot', runtime: 'vitest', bin: 'npx', command: 'npx', npxFlags: [], vitestArgs: tokens.slice(2), args: tokens.slice(1) };
    }
    if (tokens[1] === '--no-install' && tokens[2] === 'vitest') {
      return { kind: 'polyglot', runtime: 'vitest', bin: 'npx', command: 'npx', npxFlags: ['--no-install'], vitestArgs: tokens.slice(3), args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form npx verifier only allows "npx [--no-install] vitest ..."',
    };
  }
  if (head === 'vitest') {
    return { kind: 'polyglot', runtime: 'vitest', bin: 'vitest', command: 'vitest', args: tokens.slice(1) };
  }
  if (head === 'pytest') {
    return { kind: 'polyglot', runtime: 'pytest', bin: 'pytest', command: 'pytest', args: tokens.slice(1) };
  }
  if (/^(?:python|python3|py)$/.test(head)) {
    if (tokens[1] === '-m' && tokens[2] === 'pytest') {
      return { kind: 'polyglot', runtime: 'python', bin: head, command: head, args: tokens.slice(1) };
    }
    if (tokens.slice(1).some((t) => INLINE_EVAL_FLAG_RE.test(t))) {
      return {
        blocked: true,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: `Command-form verifier forbids inline ${head} evaluation flags`,
      };
    }
    return null;
  }
  if (head === 'cargo' && tokens[1] === 'test') {
    return { kind: 'polyglot', runtime: 'cargo', bin: 'cargo', command: 'cargo', args: tokens.slice(1) };
  }
  if (head === 'go' && tokens[1] === 'test') {
    return { kind: 'polyglot', runtime: 'go', bin: 'go', command: 'go', args: tokens.slice(1) };
  }
  return null;
}

// Canonical contract.verification.driver resolver shared by CLI and MCP.
// Supports polyglot test commands (npm test/t/run test*, pytest, python -m pytest,
// vitest, npx [--no-install] vitest, cargo test, go test) and direct script drivers
// (node/python/go run/sh/pwsh), rejecting raw shells, eval flags, URIs, and shell meta.
export function resolveContractDriverOptions(raw) {
  if (!raw || typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (URI_SCHEME_RE.test(trimmed)) {
    return { error: `verification.driver must reference a local file, not a URI: ${trimmed}` };
  }
  if (SHELL_META_RE.test(trimmed)) {
    return { error: `Unsupported verification.driver command: ${trimmed}` };
  }
  if (!/\s/.test(trimmed)) {
    const single = parseSafeCommandForm([trimmed]);
    if (single?.blocked) return { error: single.error };
    if (single?.kind === 'polyglot') {
      return { verifySpec: { command: single.command, args: single.args } };
    }
    return { driverPath: trimmed };
  }
  if (path.isAbsolute(trimmed)) return { driverPath: trimmed };

  const tokens = trimmed.split(/\s+/);
  const parsed = parseSafeCommandForm(tokens);
  if (parsed?.kind === 'polyglot') {
    if (tokens.some((tok) => POLYGLOT_URI_SCHEME_RE.test(tok))) {
      return { error: `verification.driver must reference a local target, not a URI: ${trimmed}` };
    }
    return { verifySpec: { command: parsed.command, args: parsed.args } };
  }
  if (tokens.some((tok) => URI_SCHEME_RE.test(tok))) {
    return { error: `verification.driver must reference a local script, not a URI: ${trimmed}` };
  }
  if (parsed?.kind === 'node-script') {
    if (parsed.preArgs.length > 0) {
      const badTrailing = parsed.args.find((arg) => arg.startsWith('-') && !NODE_BOOLEAN_FLAGS.has(arg));
      if (badTrailing) return { error: `Unsupported verification.driver option "${badTrailing}": ${trimmed}` };
      return { verifySpec: { command: tokens[0], args: tokens.slice(1) } };
    }
    return { driverPath: parsed.script, runtime: 'node', driverArgs: parsed.args };
  }

  const isShellScriptDriver =
    (tokens[0] === 'sh' && tokens.length >= 2 && !tokens[1].startsWith('-') && /\.sh$/i.test(tokens[1])) ||
    (tokens[0] === 'pwsh' && tokens.length >= 2 && !tokens[1].startsWith('-') && /\.ps1$/i.test(tokens[1]));
  if (parsed?.blocked && !isShellScriptDriver) {
    return { error: parsed.error };
  }

  const goRun = tokens[0] === 'go' && tokens[1] === 'run';
  const runtime = goRun ? 'go' : SCRIPT_DRIVER_RUNTIMES[tokens[0]];
  if (!runtime) {
    return {
      error: `Unsupported verification.driver command "${tokens[0]}" (expected polyglot test runner or node|python|go run|sh|pwsh script)`,
    };
  }
  const rest = tokens.slice(goRun ? 2 : 1);
  const firstArg = rest.findIndex((tok) => !tok.startsWith('-'));
  if (firstArg === -1) return { error: `verification.driver names no script: ${trimmed}` };
  const allowedPre = ALLOWED_DRIVER_PRE_FLAGS[runtime];
  const preFlags = rest.slice(0, firstArg);
  const badPre = preFlags.find((flag) => !allowedPre.has(flag));
  if (badPre) return { error: `Unsupported verification.driver flag "${badPre}": ${trimmed}` };
  const scriptTok = rest[firstArg];
  const trailingArgs = rest.slice(firstArg + 1);
  if (runtime === 'node' && preFlags.length > 0) {
    const badTrailing = trailingArgs.find((arg) => arg.startsWith('-') && !allowedPre.has(arg));
    if (badTrailing) return { error: `Unsupported verification.driver option "${badTrailing}": ${trimmed}` };
  }
  if (firstArg === 0) return { driverPath: scriptTok, runtime, driverArgs: trailingArgs };
  return { verifySpec: { command: tokens[0], args: tokens.slice(1) } };
}

function findBinaryOnPath(name, env = process.env) {
  const pathVal = env?.PATH ?? env?.Path ?? '';
  if (!pathVal) return null;
  const dirs = String(pathVal)
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (dirs.length === 0) return null;

  if (process.platform === 'win32') {
    const rawPathext = env?.PATHEXT ?? env?.Pathext ?? '.COM;.EXE;.BAT;.CMD';
    const pathext = String(rawPathext)
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean)
      .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
    for (const dir of dirs) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      const lowerMap = new Map();
      for (const n of names) {
        const lower = n.toLowerCase();
        if (!lowerMap.has(lower)) lowerMap.set(lower, n);
      }
      for (const ext of pathext) {
        const match = lowerMap.get(`${name}${ext}`.toLowerCase());
        if (!match) continue;
        const candidate = path.join(dir, match);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore inaccessible entry
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // ignore missing or non-executable entry
    }
  }
  return null;
}

function unwrapNpmCliFromBin(binPath, cliName) {
  const binDir = path.dirname(binPath);
  for (const candidate of [
    path.join(binDir, 'node_modules', 'npm', 'bin', `${cliName}-cli.js`),
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', `${cliName}-cli.js`),
  ]) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { command: process.execPath, prefixArgs: [candidate], direct: true };
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return null;
}

function unwrapLocalVitest(baseDir) {
  if (!baseDir) return null;
  const binName = process.platform === 'win32' ? 'vitest.cmd' : 'vitest';
  const localBin = path.join(baseDir, 'node_modules', '.bin', binName);
  try {
    if (fs.existsSync(localBin) && fs.statSync(localBin).isFile()) {
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(localBin)) {
        const unwrapped = resolveDirectExecutableFromShim(localBin);
        if (unwrapped) return unwrapped;
      } else {
        fs.accessSync(localBin, fs.constants.X_OK);
        return { command: localBin, prefixArgs: [], direct: true };
      }
    }
  } catch {
    // fall through to package entry
  }
  const entry = path.join(baseDir, 'node_modules', 'vitest', 'vitest.mjs');
  try {
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) {
      return { command: process.execPath, prefixArgs: [entry], direct: true };
    }
  } catch {
    // ignore
  }
  return null;
}

function resolvePolyglotInvocation(parsed, { baseDir, env }) {
  if (parsed.bin === 'npx') {
    const localVitest = unwrapLocalVitest(baseDir);
    if (localVitest) {
      const vitestIdx = parsed.npxFlags.length + 1;
      return {
        ok: true,
        runtime: parsed.runtime,
        command: localVitest.command,
        args: [...localVitest.prefixArgs, ...parsed.args.slice(vitestIdx)],
      };
    }
  }
  if (parsed.bin === 'vitest') {
    const localVitest = unwrapLocalVitest(baseDir);
    if (localVitest) {
      return {
        ok: true,
        runtime: parsed.runtime,
        command: localVitest.command,
        args: [...localVitest.prefixArgs, ...parsed.args],
      };
    }
  }

  const binPath = findBinaryOnPath(parsed.bin, env);
  if (!binPath) {
    return {
      ok: false,
      runtime: parsed.runtime,
      error: `Runtime "${parsed.bin}" unavailable on PATH (E10)`,
    };
  }

  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binPath)) {
    const direct =
      resolveDirectExecutableFromShim(binPath) ||
      (parsed.bin === 'npm' || parsed.bin === 'npx' ? unwrapNpmCliFromBin(binPath, parsed.bin) : null);
    if (!direct) {
      return {
        ok: false,
        runtime: parsed.runtime,
        error: `Unable to unwrap Windows shim for "${parsed.bin}" without shell (E10)`,
      };
    }
    return {
      ok: true,
      runtime: parsed.runtime,
      command: direct.command,
      args: [...direct.prefixArgs, ...parsed.args],
    };
  }

  return {
    ok: true,
    runtime: parsed.runtime,
    command: binPath,
    args: parsed.args,
  };
}

// Command-form drivers ("node --test tests/x.test.mjs", "npm test", "pytest -q", etc.)
// arrive as a verifySpec, explicit --driver command string, or contract.verification.driver.
function commandFormDriver({ verifySpec, driverPath, driverIsExistingFile, featureMap, featureMapPath, contract }) {
  if (featureMap !== null || featureMapPath) return null;
  if (verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim()) {
    const args = Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : [];
    return parseSafeCommandForm([verifySpec.command.trim(), ...args]);
  }
  if (typeof driverPath === 'string' && driverPath.trim() && !driverIsExistingFile) {
    const raw = driverPath.trim();
    const isCommandCandidate = /\s/.test(raw) || /^(?:pytest|vitest)$/.test(raw) || SHELL_META_RE.test(raw);
    if (isCommandCandidate) {
      if (SHELL_META_RE.test(raw)) {
        return {
          blocked: true,
          code: 'E15_SHELL_VERIFIER_FORBIDDEN',
          error: `Command-form verifier contains forbidden shell metacharacters: "${raw}"`,
        };
      }
      return parseSafeCommandForm(raw.split(/\s+/));
    }
    return null;
  }
  if (driverPath) return null;
  const declared = contract?.verification?.driver;
  if (typeof declared !== 'string' || !declared.trim()) return null;
  const trimmed = declared.trim();
  if (SHELL_META_RE.test(trimmed)) {
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Declared verification.driver contains forbidden shell metacharacters: "${trimmed}"`,
    };
  }
  if (!/\s/.test(trimmed) && !/^(?:pytest|vitest)$/.test(trimmed)) return null;
  return parseSafeCommandForm(trimmed.split(/\s+/));
}

function resolvePathAgainst(baseDir, inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(baseDir || process.cwd(), trimmed);
}

function safeRealPath(p) {
  if (!p || typeof p !== 'string') return null;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathKey(p) {
  const real = safeRealPath(p);
  if (!real) return null;
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

function canonicalizeTargetPath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const suffix = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(fs.realpathSync.native(cursor), ...suffix.reverse());
      } catch {
        // walk up to nearest existing ancestor
      }
    }
  }
}

function isStrictlyInsideDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizeTargetPath(p).toLowerCase() : canonicalizeTargetPath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isDefaultSensitivePath(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/');
  if (!norm) return false;
  if (DEFAULT_SENSITIVE_DIR_RE.test(norm)) return true;
  const base = norm.split('/').pop() || '';
  if (DEFAULT_SENSITIVE_EXAMPLE_RE.test(base)) return false;
  return DEFAULT_SENSITIVE_BASENAME_RE.test(base);
}

function isProtectedContractOrStateDir(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  return (
    norm === '.stackpowers' ||
    norm.endsWith('/.stackpowers') ||
    norm === '.stackpowers/contract.json' ||
    norm.endsWith('/.stackpowers/contract.json')
  );
}

function hasActiveContractAt(dir) {
  if (!dir) return false;
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  try {
    const st = fs.lstatSync(contractFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed.active !== false);
  } catch {
    return fs.existsSync(contractFile);
  }
}

export function validateVerifierOutPath(outPath, { repoDir = null, contractPath = null } = {}) {
  if (!outPath || typeof outPath !== 'string' || !outPath.trim()) return { ok: true };
  const lexicalAbs = path.resolve(outPath);
  const canonicalAbs = canonicalizeTargetPath(lexicalAbs);

  for (const candidate of [lexicalAbs, canonicalAbs]) {
    if (isProtectedContractOrStateDir(candidate)) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to overwrite protected contract or .stackpowers directory: ${outPath}`,
      };
    }
    if (isDefaultSensitivePath(candidate)) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to write output to sensitive path: ${outPath}`,
      };
    }
  }

  if (contractPath && typeof contractPath === 'string' && contractPath.trim()) {
    const canonContract = canonicalizeTargetPath(path.resolve(contractPath));
    const k1 = process.platform === 'win32' ? canonicalAbs.toLowerCase() : canonicalAbs;
    const k2 = process.platform === 'win32' ? canonContract.toLowerCase() : canonContract;
    if (k1 === k2) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to overwrite contract file: ${outPath}`,
      };
    }
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  let repoContractRoot = null;
  if (resolvedRepo) {
    try {
      repoContractRoot = findContractRepoRoot(resolvedRepo);
    } catch {
      repoContractRoot = null;
    }
  }
  let targetContractRoot = null;
  try {
    targetContractRoot = findContractRepoRoot(path.dirname(canonicalAbs));
  } catch {
    targetContractRoot = null;
  }

  const repoHasActiveContract = Boolean(repoContractRoot && hasActiveContractAt(repoContractRoot));
  const targetHasActiveContract = Boolean(targetContractRoot && hasActiveContractAt(targetContractRoot));
  const insideResolvedRepo = Boolean(
    resolvedRepo &&
    (isWithinDir(canonicalAbs, resolvedRepo) || isWithinDir(lexicalAbs, resolvedRepo)),
  );

  if (repoHasActiveContract || targetHasActiveContract || insideResolvedRepo) {
    const allowedSpDirs = [];
    if (resolvedRepo) allowedSpDirs.push(path.join(resolvedRepo, '.stackpowers'));
    if (repoContractRoot) allowedSpDirs.push(path.join(repoContractRoot, '.stackpowers'));
    if (!resolvedRepo && targetContractRoot) allowedSpDirs.push(path.join(targetContractRoot, '.stackpowers'));
    const confined = allowedSpDirs.some((spDir) => isStrictlyInsideDir(canonicalAbs, spDir));
    if (!confined) {
      const anchor = repoContractRoot || resolvedRepo || targetContractRoot;
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Output path must reside inside ${path.join(anchor, '.stackpowers')}: ${outPath}`,
      };
    }
  }

  return { ok: true, resolvedOutPath: lexicalAbs, canonicalOutPath: canonicalAbs };
}

function isWithinDir(targetPath, baseDir) {
  const targetKey = normalizePathKey(targetPath);
  const baseKey = normalizePathKey(baseDir);
  if (!targetKey || !baseKey) return false;
  return targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
}

function hasGitOrContractMarker(dir) {
  if (!dir) return false;
  try {
    return Boolean(
      fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false }) ||
      fs.lstatSync(path.join(dir, '.stackpowers', 'contract.json'), { throwIfNoEntry: false }),
    );
  } catch {
    return false;
  }
}

function inferRepoRoot(startDir) {
  if (!startDir) return null;
  const resolvedStart = path.resolve(startDir);
  if (!fs.existsSync(resolvedStart)) return null;
  let candidate = null;
  try {
    candidate = findContractRepoRoot(resolvedStart);
  } catch {
    candidate = null;
  }
  if (!candidate) {
    candidate = resolveGitWorktreeRoot(resolvedStart);
  }
  if (!candidate || !fs.existsSync(candidate) || !hasGitOrContractMarker(candidate)) {
    return null;
  }
  return path.resolve(candidate);
}

function readableControl(file, repo) {
  try {
    const target = fs.realpathSync(file);
    const nativeTarget = fs.realpathSync.native(file);
    if (repo) {
      const realRepo = fs.realpathSync.native(repo);
      const rel =
        process.platform === 'win32'
          ? path.relative(realRepo.toLowerCase(), nativeTarget.toLowerCase())
          : path.relative(realRepo, nativeTarget);
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
    }
    if (!fs.statSync(nativeTarget).isFile()) return null;
    fs.accessSync(nativeTarget, fs.constants.R_OK);
    return target;
  } catch {
    return null;
  }
}

function spawnAsync(command, args, { cwd, env, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      finish({ status: null, signal: null, stdout: '', stderr: '', error });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
    }

    if (Number.isFinite(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        killTimer.unref?.();
      }, timeout);
      timer.unref?.();
    }

    child.on('error', (error) => {
      finish({ status: null, signal: null, stdout, stderr, error });
    });

    child.on('close', (code, signal) => {
      const error = timedOut
        ? Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: 'ETIMEDOUT' })
        : null;
      finish({ status: code, signal: signal || null, stdout, stderr, error });
    });
  });
}

function prepareVerifierExecution({
  driverPath = null,
  verifySpec = null,
  runtime = null,
  preArgs: inputPreArgs = [],
  driverArgs = [],
  doctorPath = null,
  cleanupPath = null,
  negativeControlPath = null,
  contract = null,
  contractPath = null,
  featureMap = null,
  featureMapPath = null,
  repoDir = null,
  outPath = null,
  actor = 'verifier-runner',
  scenario = null,
  timeoutMs = 30000,
  dryRun = false,
  scrubEnv = false,
  surface = null,
  extraEnv = null,
} = {}) {
  if (!hasValidIntentBinding(contract)) {
    return {
      earlyReturn: { ok: false, verdict: 'BLOCKED', exitCode: 2, error: 'Contract intent does not match its declared digest.' },
    };
  }
  const explicitRepo = repoDir ? path.resolve(repoDir) : null;
  if (explicitRepo && (!fs.existsSync(explicitRepo) || !fs.statSync(explicitRepo).isDirectory())) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Repository directory does not exist: ${repoDir}`,
      },
    };
  }

  let inferredRepo = null;
  let inferredSource = null;
  if (!explicitRepo) {
    if (typeof contractPath === 'string' && contractPath.trim()) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(contractPath.trim())));
      inferredSource = 'contract';
    } else if (typeof featureMapPath === 'string' && featureMapPath.trim()) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(featureMapPath.trim())));
      inferredSource = 'feature-map';
    } else if (typeof driverPath === 'string' && driverPath.trim() && path.isAbsolute(driverPath.trim())) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(driverPath.trim())));
      inferredSource = 'driver';
    } else {
      inferredRepo = inferRepoRoot(process.cwd());
      inferredSource = 'cwd';
    }
  }
  let resolvedRepo = explicitRepo || inferredRepo;

  const baseResolveDir =
    explicitRepo ||
    (inferredSource === 'contract' && inferredRepo ? inferredRepo : process.cwd());
  let preArgs = Array.isArray(inputPreArgs) ? inputPreArgs.map(String) : [];
  const driverCandidateFile = typeof driverPath === 'string' && driverPath.trim() ? resolvePathAgainst(baseResolveDir, driverPath) : null;
  const driverIsExistingFile = Boolean(driverCandidateFile && fs.existsSync(driverCandidateFile) && fs.statSync(driverCandidateFile).isFile());
  const commandForm = commandFormDriver({ verifySpec, driverPath, driverIsExistingFile, featureMap, featureMapPath, contract });
  if (commandForm?.blocked) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: commandForm.code,
        driver: typeof driverPath === 'string' && driverPath.trim() ? driverPath.trim() : contract?.verification?.driver || null,
        error: commandForm.error,
      },
    };
  }
  let polyglotCommand = null;
  if (commandForm?.kind === 'node-script') {
    const commandScript = resolvePathAgainst(baseResolveDir, commandForm.script);
    if (commandScript && (!runtime || runtime === 'node') && fs.existsSync(commandScript) && fs.statSync(commandScript).isFile()) {
      // Run the script as a driver so the receipt binds its file digest, not a spec digest.
      verifySpec = null;
      driverPath = commandForm.script;
      runtime = 'node';
      preArgs = [...commandForm.preArgs, ...preArgs];
      driverArgs = [...commandForm.args, ...(Array.isArray(driverArgs) ? driverArgs : [])];
    } else if (typeof driverPath === 'string' && /\s/.test(driverPath.trim())) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: commandForm.script,
          error: `Driver file not found: ${commandForm.script}`,
        },
      };
    }
  } else if (commandForm?.kind === 'polyglot') {
    polyglotCommand = commandForm;
    verifySpec = { command: commandForm.command, args: commandForm.args };
    driverPath = null;
  }
  const hasVerifySpec = Boolean(verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim());
  const features = Array.isArray(featureMap?.features) ? featureMap.features : [];
  // A declared surface names the claims its single driver must demonstrate.
  const featureIds = (surface ? surface.properties : features.map((f) => f?.id))
    .filter((id) => typeof id === 'string' && id.trim());
  const specs = features.map(featureDriver);
  const mapSpec = specs[0];
  const explicit = resolvePathAgainst(baseResolveDir, driverPath);
  let mapRoot = baseResolveDir;
  if (featureMap !== null || featureMapPath) {
    // Without --repo, resolve a portable map from its own project, never by suffix.
    if (!resolvedRepo && featureMapPath) {
      const dir = path.dirname(path.resolve(featureMapPath));
      mapRoot = path.basename(dir) === '.stackpowers' ? path.dirname(dir) : dir;
    }
    const mapped = resolvePathAgainst(mapRoot, mapSpec?.driverPath);
    const matchesDriver = !explicit || normalizePathKey(explicit) === normalizePathKey(mapped);
    if (!mapSpec || new Set(featureIds).size !== features.length || new Set(specs.map((s) => JSON.stringify(s))).size !== 1 ||
        hasVerifySpec || !matchesDriver || (runtime && mapSpec.runtime && runtime !== mapSpec.runtime) || preArgs.length || driverArgs?.length) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E06_UNRESOLVED_DRIVER',
          error: 'Feature map requires one unambiguous driver invocation; verify distinct mappings separately.',
          uncovered_features: featureIds,
        },
      };
    }
  }
  const effectiveDriverArg = hasVerifySpec
    ? verifySpec.command.trim()
    : (typeof driverPath === 'string' && driverPath.trim() ? posixDriverPath(driverPath.trim()) : null) ||
      mapSpec?.driverPath ||
      null;
  const effectiveRuntime = hasVerifySpec ? 'verify-spec' : runtime || mapSpec?.runtime || null;
  const baseExtraArgs = hasVerifySpec
    ? [...(Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : []), ...(Array.isArray(driverArgs) ? driverArgs : [])]
    : [
        ...(mapSpec?.extraArgs || []),
        ...(Array.isArray(driverArgs) ? driverArgs : []),
      ];

  if (!effectiveDriverArg) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: 'Missing required --driver <path>',
      },
    };
  }

  let absDriver = null;
  if (!hasVerifySpec) {
    absDriver = explicit || resolvePathAgainst(mapRoot, effectiveDriverArg);
    if (effectiveRuntime !== 'cargo' && (!absDriver || !fs.existsSync(absDriver) || !fs.statSync(absDriver).isFile())) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: effectiveDriverArg,
          error: `Driver file not found: ${effectiveDriverArg}`,
        },
      };
    }
  } else {
    const cmdBase = path.basename(effectiveDriverArg).toLowerCase();
    if (/^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/.test(cmdBase)) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E15_SHELL_VERIFIER_FORBIDDEN',
          driver: effectiveDriverArg,
          error: `verifySpec.command forbids raw shell interpreter "${effectiveDriverArg}"; specify direct executable + args[]`,
        },
      };
    }
  }

  let absNeg = null;
  if (negativeControlPath !== null && negativeControlPath !== undefined) {
    if (typeof negativeControlPath !== 'string' || !negativeControlPath.trim()) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: effectiveDriverArg,
          negative_control_caught: false,
          error: 'Invalid empty --negative-control path',
        },
      };
    }
    absNeg = readableControl(resolvePathAgainst(baseResolveDir, negativeControlPath), resolvedRepo);
    if (!absNeg) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: effectiveDriverArg,
          negative_control: negativeControlPath,
          negative_control_caught: false,
          error: `Negative control file not found or unreadable within scope: ${negativeControlPath}`,
        },
      };
    }
  }

  let absDoctor = null;
  if (doctorPath) {
    absDoctor = resolvePathAgainst(baseResolveDir, doctorPath);
    if (!absDoctor || !fs.existsSync(absDoctor) || !fs.statSync(absDoctor).isFile()) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          phase: 'doctor',
          code: 'E10_DOCTOR_BLOCKED',
          error: `Doctor file not found: ${doctorPath}`,
        },
      };
    }
  }

  let absCleanup = null;
  if (cleanupPath) {
    absCleanup = resolvePathAgainst(baseResolveDir, cleanupPath);
    if (!absCleanup || !fs.existsSync(absCleanup) || !fs.statSync(absCleanup).isFile()) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          phase: 'cleanup',
          error: `Cleanup file not found: ${cleanupPath}`,
        },
      };
    }
  }

  const execCwd =
    explicitRepo ||
    (inferredRepo && isWithinDir(process.cwd(), inferredRepo)
      ? process.cwd()
      : inferredRepo && inferredSource === 'contract'
        ? inferredRepo
        : absDriver
          ? path.dirname(absDriver)
          : process.cwd());

  if (!explicitRepo && resolvedRepo && !hasVerifySpec && absDriver && inferredSource === 'cwd' && !isWithinDir(absDriver, resolvedRepo)) {
    resolvedRepo = null;
  }

  if (outPath) {
    const outCheck = validateVerifierOutPath(outPath, { repoDir: resolvedRepo, contractPath });
    if (!outCheck.ok) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: outCheck.code,
          error: outCheck.error,
        },
      };
    }
  }

  const childEnv = scrubEnv ? buildScrubbedEnv() : { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  if (extraEnv && typeof extraEnv === 'object') {
    Object.assign(childEnv, extraEnv);
  }

  const posInv = polyglotCommand
    ? resolvePolyglotInvocation({ ...polyglotCommand, args: baseExtraArgs }, { baseDir: execCwd, env: childEnv })
    : hasVerifySpec
      ? {
          ok: true,
          runtime: 'verify-spec',
          command: effectiveDriverArg === 'node' ? process.execPath : effectiveDriverArg,
          args: baseExtraArgs,
        }
      : resolveRuntimeInvocation(absDriver, { runtime: effectiveRuntime, preArgs, extraArgs: baseExtraArgs });
  if (!posInv.ok) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'runtime-probe',
        code: 'E10_RUNTIME_UNAVAILABLE',
        runtime: posInv.runtime,
        driver: effectiveDriverArg,
        error: posInv.error,
      },
    };
  }

  if (dryRun) {
    return {
      earlyReturn: {
        ok: true,
        dry_run: true,
        verdict: 'PASS',
        exitCode: 0,
        driver: effectiveDriverArg,
        runtime: posInv.runtime,
        command: posInv.command,
        args: posInv.args,
        cwd: execCwd,
        phases: [
          ...(absDoctor ? ['doctor'] : []),
          'positive-driver',
          ...(absNeg ? ['negative-control'] : []),
          ...(absCleanup ? ['cleanup', 'artifact-survival'] : []),
        ],
        would_write: outPath ? path.resolve(outPath) : null,
      },
    };
  }

  return {
    earlyReturn: null,
    ctx: {
      resolvedRepo,
      hasVerifySpec,
      featureIds,
      effectiveDriverArg,
      preArgs,
      baseExtraArgs,
      absDriver,
      absNeg,
      absDoctor,
      absCleanup,
      posInv,
      execCwd,
      childEnv,
      contract,
      contractPath,
      featureMap,
      outPath,
      actor,
      scenario,
      timeoutMs,
      doctorPath,
      cleanupPath,
      negativeControlPath,
      surfaceId: surface?.id || null,
    },
  };
}

function formatDoctorFailure(ctx, docProc) {
  if (!docProc.error && docProc.status === 0) return null;
  const detail =
    docProc.error?.message ||
    String(docProc.stderr || docProc.stdout || '').trim() ||
    `Doctor exited ${docProc.status}`;
  return {
    ok: false,
    verdict: 'BLOCKED',
    exitCode: 2,
    phase: 'doctor',
    code: 'E10_DOCTOR_BLOCKED',
    driver: ctx.effectiveDriverArg,
    doctor: ctx.doctorPath,
    doctor_exit_status: docProc.status ?? 2,
    error: `Environment doctor check blocked execution: ${detail}`,
  };
}

function evaluateNegativeControlResult(ctx, driverOutcome, negRun) {
  let overallVerdict = driverOutcome.verdict;
  let overallExitCode = driverOutcome.exitCode;
  let negativeControlCaught = null;
  let negDetails = '';
  if (ctx.absNeg) {
    const neg = interpretChildResult(negRun);
    // Preserve legacy Node value comparisons, not generic assert.ok setup checks.
    const comparison = ctx.posInv.runtime === 'node' && !neg.parsedJson &&
      /^AssertionError \[ERR_ASSERTION\]/m.test(negRun.stderr) &&
      /^\s+operator: '(strictEqual|deepStrictEqual|notStrictEqual|notDeepStrictEqual|match|doesNotMatch)'/m.exec(negRun.stderr);
    negativeControlCaught = negRun.status === 1 && (neg.parsedJson?.verdict === 'FAIL' || Boolean(comparison));
    negDetails = `negative_control mode=driver-arg exit=${neg.status} verdict=${neg.verdict} caught=${negativeControlCaught}`;
    if (comparison) negDetails += '\nnegative_comparison=' + comparison[1];
    const observed = neg.parsedJson?.receipt?.observed ?? neg.parsedJson?.observed;
    if (typeof observed === 'string') negDetails += '\nnegative_observed=' + sanitizeSecrets(observed);
    if (!negativeControlCaught && overallVerdict === 'PASS') {
      // A clean pass on broken input disproves the verifier. A broken run does not.
      overallVerdict = neg.verdict === 'BLOCKED' ? 'BLOCKED' : 'INCONCLUSIVE';
      if (neg.verdict === 'PASS') overallVerdict = 'FAIL';
      overallExitCode = overallVerdict === 'FAIL' ? 1 : 2;
    }
  }
  return { overallVerdict, overallExitCode, negativeControlCaught, negDetails };
}

function writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState) {
  let { overallVerdict, overallExitCode } = negState;

  // A single-purpose driver may omit properties on a conclusive run. A
  // shared driver must name the mapped features it actually checked.
  const reported = driverOutcome.parsedJson?.properties;
  const claims = Array.isArray(reported) && reported.every((id) => typeof id === 'string' && id.trim())
    ? reported : [];
  const conclusive = driverOutcome.verdict === 'PASS' || driverOutcome.parsedJson?.verdict === 'FAIL';
  const covered = ctx.featureIds.length === 1 && reported === undefined && conclusive
    ? ctx.featureIds
    : ctx.featureIds.filter((id) => claims.includes(id));
  const uncovered = ctx.featureIds.filter((id) => !covered.includes(id));
  if (overallVerdict === 'PASS' && (uncovered.length || (reported !== undefined && !claims.length))) {
    overallVerdict = 'INCONCLUSIVE';
    overallExitCode = 2;
  }

  // Probe git cleanliness after driver run and before writing verify.log
  const gitState = ctx.resolvedRepo ? probeGitState(ctx.resolvedRepo) : null;
  const dirtyRepoFiles = gitState?.isGitRepo
    ? gitState.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, ctx.resolvedRepo))
    : [];
  const isDirtyGitRepo = Boolean(gitState?.isGitRepo && dirtyRepoFiles.length > 0);

  let logDir;
  if (ctx.outPath) {
    logDir = path.dirname(path.resolve(ctx.outPath));
  } else if (ctx.resolvedRepo) {
    logDir = path.join(ctx.resolvedRepo, '.stackpowers', 'runs', `verify-${Date.now()}-${process.pid}`);
  } else {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-verify-'));
  }
  fs.mkdirSync(logDir, { recursive: true });
  // Raw output goes to a content-addressed blob; the log and receipt keep bounded tails.
  const stdoutText = sanitizeSecrets(String(driverProc.stdout || '').trim());
  const stderrText = sanitizeSecrets(String(driverProc.stderr || '').trim());
  const rawOutput = `--- stdout ---\n${String(driverProc.stdout || '')}\n--- stderr ---\n${String(driverProc.stderr || '')}\n`;
  const blob = ctx.resolvedRepo ? storeBlob(ctx.resolvedRepo, rawOutput) : null;
  const excerpt = blob ? blob.excerpt : tailExcerpt(sanitizeSecrets(rawOutput));
  // Surface receipts share one directory, so each keeps its own log.
  const logPath = path.join(logDir, ctx.surfaceId ? `${ctx.surfaceId}.verify.log` : 'verify.log');
  const logLines = [
    `driver=${ctx.absDriver || ctx.effectiveDriverArg}`,
    `runtime=${ctx.posInv.runtime}`,
    `cwd=${ctx.execCwd}`,
    `driver_exit_status=${driverOutcome.status}`,
    `driver_verdict=${driverOutcome.verdict}`,
    ...(ctx.absDoctor ? [`doctor=${ctx.absDoctor}`] : []),
    ...(ctx.absNeg ? [`negative_control=${ctx.absNeg}`, negState.negDetails] : []),
    `overall_verdict=${overallVerdict}`,
    ...(blob ? [`blob_path=${blob.blob_path}`, `blob_sha256=${blob.blob_sha256}`] : []),
    `stdout=${tailExcerpt(stdoutText)}`,
    `stderr=${tailExcerpt(stderrText)}`,
  ];
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

  const resolvedLogPath = path.resolve(logPath);
  const realLogPath = safeRealPath(resolvedLogPath);
  const realRepoPath = ctx.resolvedRepo ? safeRealPath(ctx.resolvedRepo) : null;
  const repoKey = normalizePathKey(realRepoPath);
  const logKey = normalizePathKey(realLogPath);
  const logInsideRepo = Boolean(repoKey && (logKey === repoKey || logKey.startsWith(`${repoKey}${path.sep}`)));
  const baseForValidation = logInsideRepo ? realRepoPath : safeRealPath(logDir);
  const artifactRef = logInsideRepo ? path.relative(realRepoPath, realLogPath).replace(/\\/g, '/') : resolvedLogPath;

  const extraDriverArtifacts = Array.isArray(driverOutcome.parsedJson?.artifacts)
    ? driverOutcome.parsedJson.artifacts.filter((a) => typeof a === 'string' && a.trim())
    : [];
  const allArtifacts = [...new Set([artifactRef, ...extraDriverArtifacts])];

  return {
    overallVerdict,
    overallExitCode,
    negativeControlCaught: negState.negativeControlCaught,
    claims,
    covered,
    uncovered,
    gitState,
    isDirtyGitRepo,
    logPath,
    baseForValidation,
    allArtifacts,
    blob,
    excerpt,
  };
}

function finalizeVerifierExecution(ctx, driverOutcome, state, cleanupExitStatus) {
  let { overallVerdict, overallExitCode } = state;

  // Phase 5: Post-Cleanup Artifact Survival Check (E31)
  const deletedByCleanup = [];
  for (const art of state.allArtifacts) {
    const absArt = path.isAbsolute(art) ? art : path.resolve(state.baseForValidation, art);
    if (!fs.existsSync(absArt)) {
      deletedByCleanup.push(art);
    }
  }
  let survivalError = null;
  if (deletedByCleanup.length > 0) {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
    survivalError = `E31_ARTIFACT_DELETED_BY_CLEANUP: Receipt artifact(s) missing after cleanup: ${deletedByCleanup.join(', ')}`;
  }

  const headSha = state.gitState?.isGitRepo ? state.gitState.head : ctx.resolvedRepo ? resolveGitHead(ctx.resolvedRepo) : null;
  const artifactKind = headSha && !state.isDirtyGitRepo ? 'git-commit' : 'working-tree';
  const artifactIdentity = headSha ? (state.isDirtyGitRepo ? `working-tree@${headSha}` : headSha) : 'working-tree';

  // The receipt requires a nonempty property, even for a blocked run.
  const observedProperties = ctx.featureIds.length ? state.covered : state.claims;
  const properties = observedProperties.length ? observedProperties : ['driver-exit-status'];

  // Freshness compares command strings. Keep plain tokens unchanged but
  // distinguish one argument containing spaces from multiple arguments.
  // The negative control is a runner phase, not a driver argument: keep it out
  // of the command so the receipt still matches the declared driver. Scenario
  // and observed record that the control ran and was caught.
  const tokens = ctx.hasVerifySpec
    ? [ctx.effectiveDriverArg, ...ctx.baseExtraArgs]
    : [ctx.posInv.runtime, ...ctx.preArgs, ctx.effectiveDriverArg, ...ctx.baseExtraArgs];
  const commandStr = tokens.map((arg) => !arg || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
  const verifierSpecDigest = ctx.hasVerifySpec
    ? `sha256:${crypto.createHash('sha256').update(JSON.stringify({ command: ctx.effectiveDriverArg, args: ctx.baseExtraArgs })).digest('hex')}`
    : null;
  const expectedStr = ctx.absNeg
    ? 'Positive driver exits 0 with PASS and rejects the negative control (FAIL or value comparison, exit 1)'
    : 'Positive driver exits 0 with PASS';
  const observedStr = survivalError
    ? survivalError
    : ctx.absNeg
      ? `driver=${driverOutcome.verdict} (exit ${driverOutcome.status}), negative_control=${ctx.negativeControlPath}, negative_control_caught=${state.negativeControlCaught}`
      : `driver=${driverOutcome.verdict} (exit ${driverOutcome.status})`;

  const receipt = createReceipt({
    contractId: ctx.contract?.id || 'ad-hoc-verify',
    contractRevision: ctx.contract?.revision || 1,
    contractIntentDigest: ctx.contract?.intent_digest,
    artifactKind,
    artifactIdentity,
    repoDir: ctx.resolvedRepo,
    verifierId: ctx.hasVerifySpec ? `verify-spec:${path.basename(ctx.effectiveDriverArg)}` : path.basename(ctx.absDriver),
    verifierPath: ctx.absDriver,
    ...(verifierSpecDigest ? { verifierRevision: verifierSpecDigest } : {}),
    scenario: ctx.scenario || (ctx.absNeg ? 'positive-and-negative-control' : 'driver-verification'),
    properties,
    environment: `${process.platform} ${ctx.posInv.runtime} node ${process.version}`,
    command: commandStr,
    exitStatus: overallExitCode,
    expected: expectedStr,
    observed: observedStr,
    artifacts: state.allArtifacts,
    verdict: overallVerdict,
    actor: ctx.actor || 'verifier-runner',
  });

  if (overallVerdict === 'BLOCKED' && typeof ctx.contract?.task_id === 'string' && ctx.contract.task_id.trim()) {
    receipt.task_id = ctx.contract.task_id;
  }
  if (ctx.surfaceId) receipt.surface_id = ctx.surfaceId;
  if (state.blob) {
    receipt.blob_path = state.blob.blob_path;
    receipt.blob_sha256 = state.blob.blob_sha256;
  }
  const receiptValidation = validateReceipt(receipt, { baseDir: state.baseForValidation });
  if (!receiptValidation.valid && overallVerdict === 'PASS') {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
    receipt.verdict = 'FAIL';
    receipt.exit_status = 1;
  }

  let resolvedOutPath = null;
  if (overallVerdict !== 'PASS' && state.excerpt) receipt.failure_excerpt = state.excerpt;
  if (ctx.outPath) {
    const outCheck = validateVerifierOutPath(ctx.outPath, { repoDir: ctx.resolvedRepo, contractPath: ctx.contractPath });
    if (!outCheck.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: outCheck.code,
        error: outCheck.error,
      };
    }
    resolvedOutPath = path.resolve(ctx.outPath);
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  }

  if (ctx.resolvedRepo && !isReadOnlyContract(ctx.contract)) {
    appendTraceEvent(ctx.resolvedRepo, {
      event_type: 'verify_run',
      decision: overallVerdict,
      contract_id: ctx.contract?.id || null,
      contract_rev: Number.isInteger(ctx.contract?.revision) ? ctx.contract.revision : null,
      head_sha: receipt.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null,
      duration_ms: driverOutcome.durationMs ?? 0,
    });
  }

  return {
    ok: overallVerdict === 'PASS',
    verdict: overallVerdict,
    exitCode: overallExitCode,
    runtime: ctx.posInv.runtime,
    driver: ctx.effectiveDriverArg,
    driver_exit_status: driverOutcome.status,
    ...(state.uncovered.length ? { uncovered_features: state.uncovered } : {}),
    doctor: ctx.doctorPath || null,
    cleanup: ctx.cleanupPath || null,
    cleanup_exit_status: cleanupExitStatus,
    artifacts_survived_cleanup: deletedByCleanup.length === 0,
    ...(survivalError ? { code: 'E31_ARTIFACT_DELETED_BY_CLEANUP', error: survivalError } : {}),
    ...(!survivalError && (driverOutcome.errorCode === 'ENOENT' || driverOutcome.errorCode === 'EACCES')
      ? { code: 'E10_RUNTIME_UNAVAILABLE', error: driverOutcome.detail }
      : {}),
    negative_control: ctx.negativeControlPath || null,
    negative_control_caught: state.negativeControlCaught,
    receipt,
    receipt_valid: receiptValidation.valid,
    receipt_path: resolvedOutPath,
    log_path: state.logPath,
    blob_path: state.blob?.blob_path || null,
    blob_sha256: state.blob?.blob_sha256 || null,
    feature_map: ctx.featureMap || null,
  };
}

export function runVerifier(options = {}) {
  const prep = prepareVerifierExecution(options);
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (environment/port/DB/service check -> BLOCKED exit 2 on failure)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
    if (!docInv.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'doctor',
        code: 'E10_DOCTOR_BLOCKED',
        error: docInv.error,
      };
    }
    const docProc = spawnSync(docInv.command, docInv.args, {
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      encoding: 'utf8',
      shell: false,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return docFail;
  }

  // Phase 2: Execute positive driver deterministically (shell: false)
  const driverProc = spawnSync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    encoding: 'utf8',
    shell: false,
    timeout: ctx.timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

  // Phase 3: Negative control calibration (Mode A — driver must catch negative control itself)
  let negRun = null;
  if (ctx.absNeg) {
    const controlArg = ctx.posInv.runtime === 'node' && /\.[cm]?js$/i.test(ctx.absNeg)
      ? pathToFileURL(ctx.absNeg).href : ctx.absNeg;
    negRun = readableControl(ctx.absNeg, ctx.resolvedRepo) === ctx.absNeg
      ? spawnSync(ctx.posInv.command, [...ctx.posInv.args, controlArg], {
          cwd: ctx.execCwd,
          env: { ...ctx.childEnv, SP_NEGATIVE_CONTROL_PATH: ctx.absNeg },
          encoding: 'utf8',
          shell: false,
          timeout: ctx.timeoutMs,
        })
      : { error: new Error('Negative control became unavailable') };
  }
  const negState = evaluateNegativeControlResult(ctx, driverOutcome, negRun);
  const logState = writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState);

  // Phase 4: Optional Cleanup hook
  let cleanupExitStatus = null;
  if (ctx.absCleanup) {
    const cleanInv = resolveRuntimeInvocation(ctx.absCleanup);
    if (cleanInv.ok) {
      const cleanProc = spawnSync(cleanInv.command, cleanInv.args, {
        cwd: ctx.execCwd,
        env: { ...ctx.childEnv, SP_VERIFY_LOG_PATH: logState.logPath },
        encoding: 'utf8',
        shell: false,
        timeout: ctx.timeoutMs,
      });
      cleanupExitStatus = cleanProc.status ?? 1;
    }
  }

  return finalizeVerifierExecution(ctx, driverOutcome, logState, cleanupExitStatus);
}

export async function runVerifierAsync(options = {}) {
  const prep = prepareVerifierExecution(options);
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (non-blocking)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
    if (!docInv.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'doctor',
        code: 'E10_DOCTOR_BLOCKED',
        error: docInv.error,
      };
    }
    const docProc = await spawnAsync(docInv.command, docInv.args, {
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return docFail;
  }

  // Phase 2: Execute positive driver deterministically without blocking the event loop
  const driverProc = await spawnAsync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    timeout: ctx.timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

  // Phase 3: Negative control calibration (non-blocking)
  let negRun = null;
  if (ctx.absNeg) {
    const controlArg = ctx.posInv.runtime === 'node' && /\.[cm]?js$/i.test(ctx.absNeg)
      ? pathToFileURL(ctx.absNeg).href : ctx.absNeg;
    negRun = readableControl(ctx.absNeg, ctx.resolvedRepo) === ctx.absNeg
      ? await spawnAsync(ctx.posInv.command, [...ctx.posInv.args, controlArg], {
          cwd: ctx.execCwd,
          env: { ...ctx.childEnv, SP_NEGATIVE_CONTROL_PATH: ctx.absNeg },
          timeout: ctx.timeoutMs,
        })
      : { error: new Error('Negative control became unavailable') };
  }
  const negState = evaluateNegativeControlResult(ctx, driverOutcome, negRun);
  const logState = writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState);

  // Phase 4: Optional Cleanup hook (non-blocking)
  let cleanupExitStatus = null;
  if (ctx.absCleanup) {
    const cleanInv = resolveRuntimeInvocation(ctx.absCleanup);
    if (cleanInv.ok) {
      const cleanProc = await spawnAsync(cleanInv.command, cleanInv.args, {
        cwd: ctx.execCwd,
        env: { ...ctx.childEnv, SP_VERIFY_LOG_PATH: logState.logPath },
        timeout: ctx.timeoutMs,
      });
      cleanupExitStatus = cleanProc.status ?? 1;
    }
  }

  return finalizeVerifierExecution(ctx, driverOutcome, logState, cleanupExitStatus);
}

const SURFACE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

// Read contract.verification.surfaces[] and report malformed or duplicate entries.
export function declaredSurfaces(contract) {
  const list = contract?.verification?.surfaces;
  const surfaces = Array.isArray(list) ? list : [];
  const errors = [];
  const seen = new Set();
  for (const [index, s] of surfaces.entries()) {
    const props = s?.properties;
    if (typeof s?.id !== 'string' || !SURFACE_ID_RE.test(s.id) || typeof s.driver !== 'string' || !s.driver.trim() ||
        !Array.isArray(props) || !props.length || !props.every((p) => typeof p === 'string' && p.trim())) {
      errors.push(`verification.surfaces[${index}] requires id, driver and non-empty properties[]`);
    } else if (seen.has(s.id)) {
      errors.push(`verification.surfaces[${index}] repeats id "${s.id}"`);
    }
    seen.add(s?.id);
  }
  return { surfaces, errors };
}

// Bind one surface's receipt to that surface's driver, not the contract-wide one.
export function surfaceContract(contract, surface) {
  const verification = contract?.verification && typeof contract.verification === 'object'
    ? contract.verification
    : { strategy: String(contract?.verification || 'surface') };
  return { ...contract, verification: { ...verification, driver: surface.driver } };
}

function blockedSurfaces(code, error, extra = {}) {
  return { ok: false, verdict: 'BLOCKED', exitCode: 2, code, error, ...extra };
}

// Run one declared surface (or all) and write one standard receipt per surface at
// <repo>/.stackpowers/runs/<run>/surfaces/<id>.receipt.json. The default run ID
// is keyed by HEAD and contract revision so a rerun on the same commit replaces
// only the surfaces it re-verifies.
export function runSurfaces({ contract, surface = 'all', repoDir = null, runId = null, ...options } = {}) {
  const { surfaces, errors } = declaredSurfaces(contract);
  if (!surfaces.length) return blockedSurfaces('E06_NO_SURFACES', 'Contract declares no verification.surfaces[]');
  if (errors.length) return blockedSurfaces('E06_INVALID_SURFACES', errors.join('; '));
  const selected = surface === 'all' ? surfaces : surfaces.filter((s) => s.id === surface);
  if (!selected.length) {
    return blockedSurfaces('E06_UNKNOWN_SURFACE', `Unknown surface "${surface}"`, { declared_surfaces: surfaces.map((s) => s.id) });
  }
  const repo = path.resolve(repoDir || process.cwd());
  const head = resolveGitHead(repo);
  const run = runId || (head ? `surfaces-${head.slice(0, 12)}-r${contract.revision || 1}` : `surfaces-${Date.now()}-${process.pid}`);
  if (!SURFACE_ID_RE.test(run)) return blockedSurfaces('E06_INVALID_RUN_ID', `Invalid run id "${run}"`);
  const dir = path.join(repo, '.stackpowers', 'runs', run, 'surfaces');
  const results = selected.map((s) => {
    const inline = /\s/.test(s.driver.trim());
    const res = runVerifier({
      ...options,
      driverPath: inline ? null : s.driver.trim(),
      runtime: s.runtime || options.runtime || null,
      contract: surfaceContract(contract, s),
      repoDir: repo,
      outPath: path.join(dir, `${s.id}.receipt.json`),
      surface: s,
    });
    return {
      surface_id: s.id,
      verdict: res.verdict,
      exitCode: res.exitCode,
      receipt_path: res.receipt_path || null,
      ...(res.uncovered_features ? { uncovered_properties: res.uncovered_features } : {}),
      ...(res.code ? { code: res.code } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });
  const has = (v) => results.some((r) => r.verdict === v);
  const verdict = has('FAIL') ? 'FAIL' : has('BLOCKED') ? 'BLOCKED' : has('INCONCLUSIVE') ? 'INCONCLUSIVE' : 'PASS';
  return {
    ok: verdict === 'PASS',
    verdict,
    exitCode: verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2,
    run_id: run,
    receipts_dir: dir,
    surfaces: results,
    failed_surfaces: results.filter((r) => r.verdict !== 'PASS').map((r) => r.surface_id),
  };
}

export function checkVerifierDrift({
  featureMap,
  receipt = null,
  sinceSha = null,
  repoDir = null,
} = {}) {
  if (!featureMap || typeof featureMap !== 'object' || !Array.isArray(featureMap.features)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Valid --feature-map with features[] is required',
    };
  }

  const resolvedRepo = path.resolve(repoDir || process.cwd());
  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  if (!gitRoot) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Not a git repository: ${resolvedRepo}`,
    };
  }

  const baseSha =
    (typeof sinceSha === 'string' && sinceSha.trim()) ||
    (receipt?.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null) ||
    'HEAD~1';

  const refCheck = verifyGitRef(gitRoot, baseSha);
  if (!refCheck.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: refCheck.error,
    };
  }

  let changedFiles = [];
  try {
    const diffOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', baseSha, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const wtOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    // New source files are product changes too; git diff never lists them.
    const untrackedOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const untrackedFiles = untrackedOut
      .split(/\r?\n/)
      .map((s) => normalizePosix(s.trim()))
      .filter((rel) => rel && !isIgnorableUntrackedStateLine(`?? ${rel}`, gitRoot));
    changedFiles = [
      ...new Set([
        ...diffOut.split(/\r?\n/).map((s) => normalizePosix(s.trim())).filter(Boolean),
        ...wtOut.split(/\r?\n/).map((s) => normalizePosix(s.trim())).filter(Boolean),
        ...untrackedFiles,
      ]),
    ];
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `git diff failed: ${err.message}`,
    };
  }

  const impactedFeatures = [];
  const driftedHarnesses = [];

  for (const feat of featureMap.features) {
    if (!feat || typeof feat !== 'object') continue;
    const watched = Array.isArray(feat.watched_paths) && feat.watched_paths.length > 0
      ? feat.watched_paths
      : feat.command_or_path
        ? [String(feat.command_or_path).split(/\s+/)[0]]
        : [];
    const recipe = typeof feat.verifier_recipe === 'string' ? feat.verifier_recipe : '';
    const harnessMatch = recipe.match(/([^\s"'`]+\.(?:mjs|js|cjs|py|go|sh|ps1))\b/);
    const harnessPath = feat.driver?.command || (harnessMatch ? harnessMatch[1] : null);

    const matchedWatched = watched.length > 0 ? changedFiles.filter((cf) => pathMatchesAllowed(cf, watched)) : [];
    const harnessChanged = harnessPath ? changedFiles.includes(normalizePosix(harnessPath)) : false;

    if (harnessChanged) {
      driftedHarnesses.push({
        feature_id: feat.id,
        harness: normalizePosix(harnessPath),
        product_also_changed: matchedWatched.length > 0,
      });
    }
    if (matchedWatched.length > 0 || harnessChanged) {
      impactedFeatures.push({
        feature_id: feat.id,
        surface: feat.surface,
        matched_paths: matchedWatched,
        harness_changed: harnessChanged,
        classification:
          harnessChanged && matchedWatched.length > 0
            ? 'verifier_and_product_drift'
            : harnessChanged
              ? 'verifier_drift'
              : 'product_surface_changed',
      });
    }
  }

  const hasVerifierDrift = driftedHarnesses.length > 0;
  const needsReverify = impactedFeatures.length > 0;
  const status = hasVerifierDrift
    ? 'verifier_drift'
    : needsReverify
      ? 'reverify_required'
      : 'clean_reusable';

  return {
    ok: !needsReverify,
    verdict: needsReverify ? 'FAIL' : 'PASS',
    exitCode: needsReverify ? 1 : 0,
    status,
    since_sha: baseSha,
    changed_files: changedFiles,
    impacted_features: impactedFeatures,
    drifted_harnesses: driftedHarnesses,
    receipt_reusable: !needsReverify,
  };
}
