import fs from 'node:fs';
import path from 'node:path';
import { resolveDirectExecutableFromShim } from '../trigger-lint.mjs';

// Receipts record driver paths with POSIX separators so their command matches
// the contract driver on Windows, where "\" and "/" name the same path.
export function posixDriverPath(p) {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

export function featureDriver(feat) {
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
export const NODE_BOOLEAN_FLAGS = new Set([
  '--test', '--test-only', '--experimental-test-coverage', '--enable-source-maps',
  '--experimental-vm-modules', '--no-warnings', '--trace-warnings',
]);

const NODE_TEST_SAFE_BOOL_FLAGS = new Set([
  ...NODE_BOOLEAN_FLAGS,
  '--test-force-exit', '--test-update-snapshots',
  '--experimental-strip-types', '--no-experimental-strip-types',
]);

const NODE_TEST_SAFE_VALUE_FLAGS = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-concurrency',
  '--test-reporter', '--test-reporter-destination', '--test-shard',
  '--test-timeout', '--test-isolation', '--test-rerun-failures',
  '--test-coverage-branches', '--test-coverage-functions', '--test-coverage-lines',
  '--test-coverage-include', '--test-coverage-exclude',
]);

export const SHELL_META_RE = /["'`$;&|<>()\0\r\n]/;
const RAW_SHELL_RE = /^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/i;
const INLINE_EVAL_FLAG_RE = /^(?:-e|--eval|-p|--print|-c|-command|-encodedcommand|-enc)(?:=|$)/i;
const NODE_FORBIDDEN_FLAG_RE = /^(?:-e|--eval|-p|--print|-r|--require|--import|--loader|--experimental-loader|--test-global-setup)(?:=|$)/i;
const BUN_FORBIDDEN_FLAG_RE = /^(?:-e|--eval|-p|--print|-r|--preload)(?:=|$)/i;
const DENO_FORBIDDEN_FLAG_RE = /^(?:-e|--eval|--eval-file|--preload)(?:=|$)/i;
const NPM_TEST_SCRIPT_RE = /^test(?:[:._-][A-Za-z0-9._-]*)?$/i;
const BARE_POLYGLOT_RE = /^(?:pytest|vitest|jest|deno)$/;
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

const LOCAL_BIN_FALLBACK_ENTRIES = {
  vitest: [['node_modules', 'vitest', 'vitest.mjs']],
  jest: [
    ['node_modules', 'jest', 'bin', 'jest.js'],
    ['node_modules', 'jest-cli', 'bin', 'jest.js'],
  ],
  playwright: [
    ['node_modules', '@playwright', 'test', 'cli.js'],
    ['node_modules', 'playwright', 'cli.js'],
  ],
};

// Split argv "node [flags] <single-script.mjs> [args]"; multi-target `node --test` falls through.
function splitNodeCommand(tokens) {
  if (tokens[0] !== 'node') return null;
  const rest = tokens.slice(1);
  const at = rest.findIndex((tok) => !tok.startsWith('-'));
  if (at === -1 || !/\.[cm]?js$/i.test(rest[at])) return null;
  const preArgs = rest.slice(0, at);
  if (!preArgs.every((flag) => NODE_BOOLEAN_FLAGS.has(flag))) return null;
  const args = rest.slice(at + 1);
  // Multi-file or flagged trailing args on `node --test` run as a test suite command, not a single file.
  if (preArgs.includes('--test') && args.length > 0) return null;
  return { preArgs, script: rest[at], args };
}

function parseNodeTestSuite(tokens) {
  const rest = tokens.slice(1);
  if (!rest.includes('--test')) return null;
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (afterDoubleDash) continue;
    if (tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!tok.startsWith('-')) continue;
    if (NODE_TEST_SAFE_BOOL_FLAGS.has(tok)) continue;
    const eqIdx = tok.indexOf('=');
    const flagName = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
    if (NODE_TEST_SAFE_VALUE_FLAGS.has(flagName)) {
      if (eqIdx === -1) {
        if (i + 1 >= rest.length) {
          return {
            blocked: true,
            code: 'E15_SHELL_VERIFIER_FORBIDDEN',
            error: `Command-form node --test flag "${tok}" requires a value`,
          };
        }
        i++;
      }
      continue;
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Command-form node --test verifier forbids flag "${tok}"`,
    };
  }
  return { kind: 'polyglot', runtime: 'node', bin: 'node', command: 'node', args: rest };
}

export function parseSafeCommandForm(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  if (tokens.some((t) => typeof t !== 'string' || SHELL_META_RE.test(t))) {
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form verifier contains forbidden shell metacharacters',
    };
  }
  const head = tokens[0];
  const base = path.basename(head).toLowerCase();
  if (RAW_SHELL_RE.test(base)) {
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Command-form verifier forbids raw shell interpreter "${head}"; specify direct executable + args`,
    };
  }
  if (head === 'node') {
    if (tokens.slice(1).some((t) => NODE_FORBIDDEN_FLAG_RE.test(t) || INLINE_EVAL_FLAG_RE.test(t))) {
      return {
        blocked: true,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: 'Command-form verifier forbids inline node evaluation/preload flags (-e/--eval/-p/--print/-r/--require/--import/--loader)',
      };
    }
    const nodeCmd = splitNodeCommand(tokens);
    if (nodeCmd) return { kind: 'node-script', ...nodeCmd };
    return parseNodeTestSuite(tokens);
  }
  if (head === 'npm' || head === 'pnpm') {
    if (tokens[1] === 'test' || tokens[1] === 't') {
      return { kind: 'polyglot', runtime: head, bin: head, command: head, args: tokens.slice(1) };
    }
    if (tokens[1] === 'run' && NPM_TEST_SCRIPT_RE.test(tokens[2] || '')) {
      return { kind: 'polyglot', runtime: head, bin: head, command: head, args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: `Command-form ${head} verifier only allows "${head} test", "${head} t", or "${head} run test..."`,
    };
  }
  if (head === 'yarn') {
    if (tokens[1] === 'test') {
      return { kind: 'polyglot', runtime: 'yarn', bin: 'yarn', command: 'yarn', args: tokens.slice(1) };
    }
    if (tokens[1] === 'run' && NPM_TEST_SCRIPT_RE.test(tokens[2] || '')) {
      return { kind: 'polyglot', runtime: 'yarn', bin: 'yarn', command: 'yarn', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form yarn verifier only allows "yarn test" or "yarn run test..."',
    };
  }
  if (head === 'bun') {
    if (tokens.slice(1).some((t) => BUN_FORBIDDEN_FLAG_RE.test(t) || INLINE_EVAL_FLAG_RE.test(t))) {
      return {
        blocked: true,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: 'Command-form bun verifier forbids inline evaluation/preload flags',
      };
    }
    if (tokens[1] === 'test') {
      return { kind: 'polyglot', runtime: 'bun', bin: 'bun', command: 'bun', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form bun verifier only allows "bun test ..."',
    };
  }
  if (head === 'deno') {
    if (tokens.slice(1).some((t) => DENO_FORBIDDEN_FLAG_RE.test(t) || INLINE_EVAL_FLAG_RE.test(t))) {
      return {
        blocked: true,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        error: 'Command-form deno verifier forbids inline evaluation/preload flags',
      };
    }
    if (tokens[1] === 'test') {
      return { kind: 'polyglot', runtime: 'deno', bin: 'deno', command: 'deno', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form deno verifier only allows "deno test ..."',
    };
  }
  if (head === 'npx') {
    const hasNoInstall = tokens[1] === '--no-install';
    const npxFlags = hasNoInstall ? ['--no-install'] : [];
    const pkgIdx = hasNoInstall ? 2 : 1;
    const pkg = tokens[pkgIdx];
    if (pkg === 'vitest') {
      return { kind: 'polyglot', runtime: 'vitest', bin: 'npx', localBin: 'vitest', command: 'npx', npxFlags, vitestArgs: tokens.slice(pkgIdx + 1), args: tokens.slice(1) };
    }
    if (pkg === 'jest') {
      return { kind: 'polyglot', runtime: 'jest', bin: 'npx', localBin: 'jest', command: 'npx', npxFlags, args: tokens.slice(1) };
    }
    if (pkg === 'playwright' && tokens[pkgIdx + 1] === 'test') {
      return { kind: 'polyglot', runtime: 'playwright', bin: 'npx', localBin: 'playwright', command: 'npx', npxFlags, args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form npx verifier only allows "npx [--no-install] vitest|jest|playwright test ..."',
    };
  }
  if (head === 'vitest') {
    return { kind: 'polyglot', runtime: 'vitest', bin: 'vitest', localBin: 'vitest', command: 'vitest', args: tokens.slice(1) };
  }
  if (head === 'jest') {
    return { kind: 'polyglot', runtime: 'jest', bin: 'jest', localBin: 'jest', command: 'jest', args: tokens.slice(1) };
  }
  if (head === 'playwright') {
    if (tokens[1] === 'test') {
      return { kind: 'polyglot', runtime: 'playwright', bin: 'playwright', localBin: 'playwright', command: 'playwright', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form playwright verifier only allows "playwright test ..."',
    };
  }
  if (head === 'uv') {
    if (tokens[1] === 'run' && tokens[2] === 'pytest') {
      return { kind: 'polyglot', runtime: 'pytest', bin: 'uv', command: 'uv', args: tokens.slice(1) };
    }
    return {
      blocked: true,
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: 'Command-form uv verifier only allows "uv run pytest ..."',
    };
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
// Supports polyglot test commands (node --test suites, npm/pnpm/yarn/bun/deno test,
// vitest, jest, playwright test, pytest, uv run pytest, cargo test, go test) and
// direct script drivers (node/python/go run/sh/pwsh), rejecting raw shells, eval flags,
// URIs, and shell metacharacters.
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

export function findBinaryOnPath(name, env = process.env) {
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

export function unwrapNpmCliFromBin(binPath, cliName) {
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

export function unwrapLocalBin(baseDir, binName) {
  if (!baseDir || !binName) return null;
  const shimName = process.platform === 'win32' ? `${binName}.cmd` : binName;
  const localBin = path.join(baseDir, 'node_modules', '.bin', shimName);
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
  const fallbacks = LOCAL_BIN_FALLBACK_ENTRIES[binName] || [];
  for (const parts of fallbacks) {
    const entry = path.join(baseDir, ...parts);
    try {
      if (fs.existsSync(entry) && fs.statSync(entry).isFile()) {
        return { command: process.execPath, prefixArgs: [entry], direct: true };
      }
    } catch {
      // ignore unreadable entry
    }
  }
  return null;
}

const NODE_TEST_VAL_FLAGS = /^--(?:test-name-pattern|test-skip-pattern|test-reporter|test-reporter-destination|test-concurrency|test-shard|test-timeout)$/;
function expandNodeTestDirArgs(args, baseDir) {
  if (!baseDir || !args.includes('--test')) return args;
  const out = [];
  const collect = (dir, acc) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) collect(full, acc);
      else if (ent.isFile() && /\.(?:test|spec)\.[cm]?js$|^test(?:[-_.].+)?\.[cm]?js$/i.test(ent.name)) acc.push(path.relative(baseDir, full).replace(/\\/g, '/'));
    }
  };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok.startsWith('-')) { out.push(tok); if (NODE_TEST_VAL_FLAGS.test(tok) && i + 1 < args.length) out.push(args[++i]); continue; }
    const abs = !/[*?[]/.test(tok) ? path.resolve(baseDir, tok) : null;
    if (abs && fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) { const files = []; collect(abs, files); if (files.length) { out.push(...files); continue; } }
    out.push(tok);
  }
  return out;
}

export function resolvePolyglotInvocation(parsed, { baseDir, env }) {
  if (parsed.bin === 'node') return { ok: true, runtime: 'node', command: process.execPath, args: expandNodeTestDirArgs(parsed.args, baseDir) };
  if (parsed.localBin) {
    const local = unwrapLocalBin(baseDir, parsed.localBin);
    if (local) {
      if (parsed.bin === 'npx') {
        const binIdx = (parsed.npxFlags?.length || 0) + 1;
        return {
          ok: true,
          runtime: parsed.runtime,
          command: local.command,
          args: [...local.prefixArgs, ...parsed.args.slice(binIdx)],
        };
      }
      return {
        ok: true,
        runtime: parsed.runtime,
        command: local.command,
        args: [...local.prefixArgs, ...parsed.args],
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
export function commandFormDriver({ verifySpec, driverPath, driverIsExistingFile, featureMap, featureMapPath, contract }) {
  if (featureMap !== null || featureMapPath) return null;
  if (verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim()) {
    const args = Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : [];
    return parseSafeCommandForm([verifySpec.command.trim(), ...args]);
  }
  if (typeof driverPath === 'string' && driverPath.trim() && !driverIsExistingFile) {
    const raw = driverPath.trim();
    const isCommandCandidate = /\s/.test(raw) || BARE_POLYGLOT_RE.test(raw) || SHELL_META_RE.test(raw);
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
  if (!/\s/.test(trimmed) && !BARE_POLYGLOT_RE.test(trimmed)) return null;
  return parseSafeCommandForm(trimmed.split(/\s+/));
}
