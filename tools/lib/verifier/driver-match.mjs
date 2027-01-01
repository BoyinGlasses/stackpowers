import fs from 'node:fs';
import path from 'node:path';
import {
  parseSafeCommandForm,
  posixDriverPath,
  resolveContractDriverOptions,
} from './command-form.mjs';
import { persistBlockedReceipt } from './finalize.mjs';
import {
  canonicalizeTargetPath,
  isWithinDir,
  resolvePathAgainst,
} from './out-path.mjs';

const UNSAFE_QUOTED_SHELL_RE = /['`$;&|<>()\0\r\n]/;

function tokenizeDoubleQuotedCommand(raw) {
  if (!raw || UNSAFE_QUOTED_SHELL_RE.test(raw) || !raw.includes('"')) return null;
  const tokens = [];
  let cur = '';
  let inQuote = false;
  let hasTok = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote) {
      if (ch === '"') {
        inQuote = false;
      } else if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        cur += raw[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuote = true;
      hasTok = true;
    } else if (/\s/.test(ch)) {
      if (hasTok) {
        tokens.push(cur);
        cur = '';
        hasTok = false;
      }
    } else {
      cur += ch;
      hasTok = true;
    }
  }
  if (inQuote) return null;
  if (hasTok) tokens.push(cur);
  return tokens.length > 0 ? tokens : null;
}

export function contractDeclaresVerification(contract) {
  const v = contract && typeof contract === 'object' && contract.active !== false ? contract.verification : null;
  return Boolean(v && typeof v === 'object' && ((typeof v.driver === 'string' && v.driver.trim()) || (Array.isArray(v.surfaces) && v.surfaces.length > 0)));
}

export function canonicalRuntimeName(rt) {
  const n = String(rt || '').trim().toLowerCase();
  if (!n) return null;
  if (/^(?:python|python3|py)$/.test(n)) return 'python';
  if (n === 'go run' || n === 'go') return 'go';
  if (n === 'node' || n === 'nodejs') return 'node';
  return /^(?:pwsh|powershell|powershell\.exe)$/.test(n) ? 'pwsh' : n;
}

export function impliedRuntimeForDriver(driverRaw, explicitRuntime = null) {
  if (explicitRuntime) return canonicalRuntimeName(explicitRuntime);
  const trimmed = String(driverRaw || '').trim();
  if (!trimmed) return null;
  const opts = resolveContractDriverOptions(trimmed);
  if (opts.runtime) return canonicalRuntimeName(opts.runtime);
  if (opts.verifySpec?.command) {
    const parsed = parseSafeCommandForm([opts.verifySpec.command, ...(opts.verifySpec.args || [])]);
    return canonicalRuntimeName(parsed?.runtime || path.basename(opts.verifySpec.command));
  }
  const ext = path.extname(opts.driverPath || trimmed).toLowerCase();
  return { '.mjs': 'node', '.js': 'node', '.cjs': 'node', '.py': 'python', '.go': 'go', '.sh': 'sh', '.ps1': 'pwsh' }[ext] || null;
}

export function checkRuntimeOverrideConflict({ contract, surface, explicitRuntime }) {
  if (!explicitRuntime || !contractDeclaresVerification(contract)) return null;
  const want = canonicalRuntimeName(explicitRuntime);
  if (surface) {
    const implied = impliedRuntimeForDriver(surface.driver, surface.runtime || null);
    return implied && want !== implied ? implied : null;
  }
  const v = contract.verification;
  if (typeof v.driver === 'string' && v.driver.trim()) {
    const implied = impliedRuntimeForDriver(v.driver);
    return implied && want !== implied ? implied : null;
  }
  const impliedList = (Array.isArray(v.surfaces) ? v.surfaces : []).map((s) => impliedRuntimeForDriver(s?.driver, s?.runtime || null)).filter(Boolean);
  return impliedList.length > 0 && !impliedList.includes(want) ? impliedList[0] : null;
}

function canonicalCommandBin(bin) {
  const n = String(bin || '').trim();
  if (!n) return '';
  if (/^(?:python|python3|py)$/i.test(n)) return 'python';
  if (/^(?:node|nodejs)$/i.test(n)) return 'node';
  if (/^(?:pwsh|powershell|powershell\.exe)$/i.test(n)) return 'pwsh';
  return n;
}

function normalizeCommandArgs(args) {
  return (Array.isArray(args) ? args : []).map((arg) => {
    const s = String(arg);
    return process.platform === 'win32' ? s.replace(/\\/g, '/') : s;
  });
}

function canonPathKey(p) {
  if (!p) return null;
  const c = canonicalizeTargetPath(p);
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseVerifySpecAsDriverSpec(command, args) {
  const cmd = String(command || '').trim();
  const argList = Array.isArray(args) ? args.map(String) : [];
  if (!cmd) return null;
  const parsed = parseSafeCommandForm([cmd, ...argList]);
  if (parsed?.kind === 'node-script') {
    return { kind: 'script', runtime: 'node', script: parsed.script, preArgs: parsed.preArgs, args: parsed.args };
  }
  const cmdLower = cmd.toLowerCase();
  const isPy = /^(?:python|python3|py)$/.test(cmdLower);
  const isGoRun = cmdLower === 'go' && argList[0] === 'run';
  const isShellScript = cmdLower === 'sh' || /^(?:pwsh|powershell|powershell\.exe)$/.test(cmdLower);
  if ((isPy && !(argList[0] === '-m' && argList[1] === 'pytest')) || isGoRun || isShellScript) {
    const rest = isGoRun ? argList.slice(1) : argList;
    const scriptIdx = rest.findIndex((tok) => tok && !tok.startsWith('-'));
    if (scriptIdx >= 0) {
      return {
        kind: 'script',
        runtime: canonicalRuntimeName(cmdLower),
        script: rest[scriptIdx],
        preArgs: rest.slice(0, scriptIdx),
        args: rest.slice(scriptIdx + 1),
      };
    }
  }
  return { kind: 'command', command: canonicalCommandBin(cmd), args: normalizeCommandArgs(argList) };
}

function normalizeDeclaredDriverSpec(rawDriver, candidateBases) {
  const trimmed = String(rawDriver || '').trim();
  if (!trimmed) return null;
  const existingFile = candidateBases.some((base) => {
    const resolved = resolvePathAgainst(base, trimmed);
    return Boolean(resolved && fs.existsSync(resolved) && fs.statSync(resolved).isFile());
  });
  if (existingFile) {
    return { kind: 'script', runtime: impliedRuntimeForDriver(trimmed), script: trimmed, preArgs: [], args: [] };
  }
  const opts = resolveContractDriverOptions(trimmed);
  if (!opts.error) {
    if (opts.driverPath) {
      return {
        kind: 'script',
        runtime: canonicalRuntimeName(opts.runtime) || impliedRuntimeForDriver(opts.driverPath),
        script: opts.driverPath,
        preArgs: [],
        args: Array.isArray(opts.driverArgs) ? opts.driverArgs.map(String) : [],
      };
    }
    if (opts.verifySpec?.command) {
      return parseVerifySpecAsDriverSpec(opts.verifySpec.command, opts.verifySpec.args || []);
    }
  }
  const quotedTokens = tokenizeDoubleQuotedCommand(trimmed);
  if (quotedTokens) {
    const spec = parseVerifySpecAsDriverSpec(quotedTokens[0], quotedTokens.slice(1));
    if (spec && !spec.blocked) return spec;
  }
  return { kind: 'invalid', raw: trimmed, error: opts.error || `Unsupported verification.driver: ${trimmed}` };
}

function normalizeRequestedDriverSpec({ driverPath, verifySpec, runtime, preArgs, driverArgs, candidateBases }) {
  const safePre = Array.isArray(preArgs) ? preArgs.map(String) : [];
  const safeArgs = Array.isArray(driverArgs) ? driverArgs.map(String) : [];
  if (verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim()) {
    return parseVerifySpecAsDriverSpec(verifySpec.command.trim(), [
      ...(Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : []),
      ...safeArgs,
    ]);
  }
  const trimmed = typeof driverPath === 'string' ? driverPath.trim() : '';
  if (!trimmed) return null;
  const existingFile = candidateBases.some((base) => {
    const resolved = resolvePathAgainst(base, trimmed);
    return Boolean(resolved && fs.existsSync(resolved) && fs.statSync(resolved).isFile());
  });
  if (existingFile) {
    return {
      kind: 'script',
      runtime: canonicalRuntimeName(runtime) || impliedRuntimeForDriver(trimmed),
      script: trimmed,
      preArgs: safePre,
      args: safeArgs,
    };
  }
  if (/\s/.test(trimmed) || /^(?:pytest|vitest|jest|deno)$/.test(trimmed)) {
    const parsed = normalizeDeclaredDriverSpec(trimmed, candidateBases);
    if (!parsed || parsed.kind === 'invalid') return { kind: 'invalid', raw: trimmed };
    if (parsed.kind === 'script') {
      return {
        ...parsed,
        runtime: canonicalRuntimeName(runtime) || parsed.runtime,
        preArgs: [...parsed.preArgs, ...safePre],
        args: [...parsed.args, ...safeArgs],
      };
    }
    return { ...parsed, args: [...parsed.args, ...normalizeCommandArgs(safeArgs)] };
  }
  return {
    kind: 'script',
    runtime: canonicalRuntimeName(runtime) || impliedRuntimeForDriver(trimmed),
    script: trimmed,
    preArgs: safePre,
    args: safeArgs,
  };
}

function resolveContractBaseDir(contractPath) {
  if (typeof contractPath !== 'string' || !contractPath.trim()) return null;
  const dir = path.dirname(path.resolve(contractPath.trim()));
  return path.basename(dir) === '.stackpowers' ? path.dirname(dir) : dir;
}

export function matchesDeclaredVerificationDriver({
  declaredDriver,
  driverPath = null,
  verifySpec = null,
  runtime = null,
  preArgs = [],
  driverArgs = [],
  baseResolveDir = process.cwd(),
  resolvedRepo = null,
  contractPath = null,
  featureMapPath = null,
  actualBaseDir = null,
  checkArgs = true,
} = {}) {
  const declared = typeof declaredDriver === 'string' ? declaredDriver.trim() : '';
  if (!declared) return true;
  const contractDir = resolveContractBaseDir(contractPath);
  const featureMapDir = resolveContractBaseDir(featureMapPath);
  const candidateBases = [...new Set([baseResolveDir, resolvedRepo, contractDir, featureMapDir, actualBaseDir].filter(Boolean))];
  const declSpec = normalizeDeclaredDriverSpec(declared, candidateBases);
  const actSpec = normalizeRequestedDriverSpec({ driverPath, verifySpec, runtime, preArgs, driverArgs, candidateBases });
  if (!declSpec || !actSpec) return false;
  if (declSpec.kind === 'invalid') {
    return actSpec.kind === 'invalid' && actSpec.raw === declSpec.raw;
  }
  if (actSpec.kind !== declSpec.kind) return false;
  if (declSpec.kind === 'command') {
    return declSpec.command === actSpec.command && (!checkArgs || arraysEqual(declSpec.args, actSpec.args));
  }
  if (declSpec.runtime && actSpec.runtime && declSpec.runtime !== actSpec.runtime) return false;
  if (checkArgs) {
    if (!arraysEqual(declSpec.preArgs, actSpec.preArgs)) return false;
    if (!arraysEqual(declSpec.args, actSpec.args)) return false;
  }

  const actAbs = resolvePathAgainst(actualBaseDir || baseResolveDir, actSpec.script);
  const actKey = canonPathKey(actAbs);
  if (!actKey) return false;
  const directMatch = candidateBases.some((base) => {
    const declAbs = resolvePathAgainst(base, declSpec.script);
    return Boolean(declAbs && canonPathKey(declAbs) === actKey);
  });
  if (directMatch) return true;

  if (!resolvedRepo && !contractPath && !featureMapPath && path.isAbsolute(actSpec.script) && !path.isAbsolute(declSpec.script)) {
    const normRel = declSpec.script.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normRel && !normRel.startsWith('..') && !normRel.includes('/../')) {
      const suffix = process.platform === 'win32' ? `/${normRel.toLowerCase()}` : `/${normRel}`;
      const actPosix = actKey.replace(/\\/g, '/');
      if (actPosix.endsWith(suffix)) return true;
    }
  }
  return false;
}

export function isReadableRegularFile(filePath) {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function buildMissingDriverBlockedReturn({
  missingDriverArg,
  absMissingDriver,
  missingPreArgs = [],
  missingExtraArgs = [],
  missingRuntime = null,
  declaredDriverForCheck = null,
  contract = null,
  contractPath = null,
  surface = null,
  featureIds = [],
  actor = 'verifier-runner',
  scenario = null,
  outPath = null,
  dryRun = false,
  explicitRepo = null,
  resolvedRepo = null,
  inferredSource = null,
  baseResolveDir = process.cwd(),
  featureMapPath = null,
  actualBaseDir = null,
}) {
  const driverPosix = posixDriverPath(missingDriverArg);
  const error = `Driver file not found: ${driverPosix}`;
  const isDeclaredMatch = Boolean(
    declaredDriverForCheck &&
    matchesDeclaredVerificationDriver({
      declaredDriver: declaredDriverForCheck,
      driverPath: missingDriverArg,
      runtime: missingRuntime,
      preArgs: missingPreArgs,
      driverArgs: missingExtraArgs,
      baseResolveDir,
      resolvedRepo,
      contractPath,
      featureMapPath,
      actualBaseDir: actualBaseDir || baseResolveDir,
    }),
  );
  const effectiveRepo =
    !explicitRepo && resolvedRepo && absMissingDriver && inferredSource === 'cwd' && !isWithinDir(absMissingDriver, resolvedRepo)
      ? null
      : resolvedRepo;
  const persisted =
    isDeclaredMatch && !dryRun && outPath
      ? persistBlockedReceipt({
          outPath,
          resolvedRepo: effectiveRepo,
          contract,
          contractPath,
          hasVerifySpec: false,
          effectiveDriverArg: driverPosix,
          preArgs: missingPreArgs,
          baseExtraArgs: missingExtraArgs,
          absDriver: absMissingDriver ? canonicalizeTargetPath(absMissingDriver) : null,
          runtime: missingRuntime || impliedRuntimeForDriver(driverPosix),
          featureIds,
          actor,
          scenario,
          surfaceId: surface?.id || null,
          phase: 'preflight',
          code: 'E10_DRIVER_UNAVAILABLE',
          error,
        })
      : null;
  return {
    earlyReturn: {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      phase: 'preflight',
      code: 'E10_DRIVER_UNAVAILABLE',
      driver: driverPosix,
      error,
      ...(persisted || {}),
    },
  };
}

export function isDeclaredDoctorPath({ contract, surface, absDoctor, baseResolveDir, resolvedRepo }) {
  if (!contractDeclaresVerification(contract)) return true;
  if (!absDoctor) return false;
  const pick = (val) => (typeof val === 'string' && val.trim() ? [val.trim()] : []);
  const rawList = surface
    ? (pick(surface.doctor).length ? pick(surface.doctor) : pick(contract?.verification?.doctor))
    : [...pick(contract?.verification?.doctor), ...(Array.isArray(contract?.verification?.surfaces) ? contract.verification.surfaces.flatMap((s) => pick(s?.doctor)) : [])];
  if (!rawList.length) return false;
  const actKey = canonPathKey(absDoctor);
  if (!actKey) return false;
  const bases = [baseResolveDir, resolvedRepo].filter(Boolean);
  return rawList.some((raw) => bases.some((base) => {
    const resolved = resolvePathAgainst(base, raw);
    return Boolean(resolved && canonPathKey(resolved) === actKey);
  }));
}
