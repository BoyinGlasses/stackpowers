import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildProbeEnv } from '../fault-probe.mjs';

export const VALID_BRIDGE_MODES = new Set(['off', 'auto', 'tlc', 'lean']);

function buildProverEnv(rawEnv) {
  const src = rawEnv || process.env;
  const extra = {};
  if (typeof src.TLA2TOOLS_JAR === 'string' && src.TLA2TOOLS_JAR.trim()) {
    extra.TLA2TOOLS_JAR = src.TLA2TOOLS_JAR.trim();
  }
  if (typeof src.JAVA_HOME === 'string' && src.JAVA_HOME.trim()) {
    extra.JAVA_HOME = src.JAVA_HOME.trim();
  }
  return buildProbeEnv(extra, src);
}

function resolveBinarySpec(override, fallbackCmd) {
  if (override && typeof override === 'object' && typeof override.command === 'string') {
    return { command: override.command, prefixArgs: Array.isArray(override.args) ? [...override.args] : [] };
  }
  if (typeof override === 'string' && override.trim()) {
    return { command: override.trim(), prefixArgs: [] };
  }
  return { command: fallbackCmd, prefixArgs: [] };
}

export function probeTlcProver({ env = null, proverBinaries = null } = {}) {
  const safeEnv = buildProverEnv(env);
  if (proverBinaries?.tlc !== null) {
    const tlcSpec = resolveBinarySpec(proverBinaries?.tlc, 'tlc');
    const probe = spawnSync(tlcSpec.command, [...tlcSpec.prefixArgs, '-h'], {
      env: safeEnv, encoding: 'utf8', shell: false, timeout: 5000,
    });
    if (!probe.error && probe.status !== null) {
      return {
        available: true,
        prover: 'tlc',
        mode: 'tlc-cli',
        command: tlcSpec.command,
        prefixArgs: tlcSpec.prefixArgs,
      };
    }
  }

  const jarPath = safeEnv.TLA2TOOLS_JAR;
  if (jarPath && fs.existsSync(jarPath) && fs.statSync(jarPath).isFile()) {
    const javaSpec = resolveBinarySpec(proverBinaries?.java, 'java');
    const probe = spawnSync(javaSpec.command, [...javaSpec.prefixArgs, '-version'], {
      env: safeEnv, encoding: 'utf8', shell: false, timeout: 5000,
    });
    if (!probe.error && probe.status === 0) {
      return {
        available: true,
        prover: 'tlc',
        mode: 'java-jar',
        command: javaSpec.command,
        prefixArgs: [...javaSpec.prefixArgs, '-XX:+UseParallelGC', '-cp', jarPath, 'tlc2.TLC'],
      };
    }
  }

  return {
    available: false,
    prover: 'tlc',
    reason: 'TLC unavailable: neither "tlc" on PATH nor valid TLA2TOOLS_JAR + java found (E10)',
  };
}

export function probeLeanProver({ env = null, proverBinaries = null } = {}) {
  const safeEnv = buildProverEnv(env);
  const leanSpec = resolveBinarySpec(proverBinaries?.lean, 'lean');
  const probe = spawnSync(leanSpec.command, [...leanSpec.prefixArgs, '--version'], {
    env: safeEnv, encoding: 'utf8', shell: false, timeout: 5000,
  });
  if (!probe.error && probe.status === 0) {
    return {
      available: true,
      prover: 'lean',
      mode: 'lean-cli',
      command: leanSpec.command,
      prefixArgs: leanSpec.prefixArgs,
    };
  }
  return {
    available: false,
    prover: 'lean',
    reason: 'Lean 4 unavailable: "lean" executable not found on PATH (E10)',
  };
}

export function parseTlcOutput(stdout, stderr, exitStatus) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const invMatch = combined.match(/Error:\s+Invariant\s+(\S+)\s+is\s+violated/i);
  const propMatch = combined.match(/Error:\s+(?:Temporal\s+)?property\s+(\S+)\s+is\s+violated/i);
  const deadlockMatch = /Error:\s+Deadlock\s+reached/i.test(combined);
  const genMatch = combined.match(/(\d+)\s+states?\s+generated/i);
  const distMatch = combined.match(/(\d+)\s+distinct\s+states?\s+found/i);
  const noError = /Model\s+checking\s+completed\.\s+No\s+error\s+has\s+been\s+found/i.test(combined);

  const trace = [];
  let current = null;
  for (const line of combined.split(/\r?\n/)) {
    const stateHdr = line.match(/^State\s+(\d+):\s*<([^>]+)>/);
    if (stateHdr) {
      if (current) trace.push(current);
      current = {
        step: trace.length + 1,
        state_num: Number(stateHdr[1]),
        action: stateHdr[2].trim(),
        vars: {},
      };
      continue;
    }
    if (current) {
      const assign = line.match(/^\s*(?:\/\\\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
      if (assign) {
        current.vars[assign[1]] = assign[2].trim();
      } else if (line.trim() === '' || /^\d+\s+states?\s+generated/i.test(line.trim())) {
        trace.push(current);
        current = null;
      }
    }
  }
  if (current) trace.push(current);

  const violatedInvariant = invMatch
    ? invMatch[1]
    : propMatch
      ? propMatch[1]
      : deadlockMatch
        ? 'DEADLOCK'
        : null;

  const passed = exitStatus === 0 && !violatedInvariant && (noError || !/\bError:/i.test(combined));
  return {
    ok: passed,
    verdict: passed ? 'PASS' : 'FAIL',
    exitCode: passed ? 0 : 1,
    status: passed ? 'passed' : 'failed',
    violated_invariant: violatedInvariant,
    states_generated: genMatch ? Number(genMatch[1]) : null,
    states_distinct: distMatch ? Number(distMatch[1]) : null,
    counterexample_trace: trace,
    counterexample: trace,
    error: passed ? null : (violatedInvariant ? `TLC violated ${violatedInvariant}` : (combined.trim().slice(0, 400) || `TLC exited ${exitStatus}`)),
  };
}

export function parseLeanOutput(stdout, stderr, exitStatus) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const diagnostics = [];
  for (const line of combined.split(/\r?\n/)) {
    const m = line.match(/^(.+?):(\d+):(\d+):\s*(error|warning|info):\s*(.+)$/i);
    if (m) {
      diagnostics.push({
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4].toLowerCase(),
        message: m[5].trim(),
      });
    }
  }
  const hasSorry = /declaration\s+uses\s+['`]?sorry['`]?|\buses\s+['`]?admit['`]?/i.test(combined);
  const hasErrors = exitStatus !== 0 || diagnostics.some((d) => d.severity === 'error');
  const passed = !hasErrors && !hasSorry;
  return {
    ok: passed,
    verdict: passed ? 'PASS' : 'FAIL',
    exitCode: passed ? 0 : 1,
    status: passed ? 'passed' : 'failed',
    has_sorry: hasSorry,
    diagnostics,
    error: passed
      ? null
      : hasSorry
        ? "Lean 4 reported unproved 'sorry'/'admit' declaration"
        : (diagnostics.find((d) => d.severity === 'error')?.message || combined.trim().slice(0, 400) || `Lean exited ${exitStatus}`),
  };
}

export function runProverBridge({
  bridge = 'off',
  tlaSpecPath = null,
  tlaCfgPath = null,
  leanSpecPath = null,
  cwd = null,
  env = null,
  proverBinaries = null,
  timeoutMs = 60000,
} = {}) {
  const requested = String(bridge || 'off').toLowerCase();
  if (!VALID_BRIDGE_MODES.has(requested)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'INVALID_BRIDGE_MODE',
      requested,
      status: 'error',
      error: `Invalid bridge mode "${bridge}". Expected one of: off, auto, tlc, lean`,
    };
  }
  if (requested === 'off') {
    return { ok: true, requested: 'off', status: 'skipped', prover: null };
  }

  const targetProver = requested === 'tlc'
    ? 'tlc'
    : requested === 'lean'
      ? 'lean'
      : tlaSpecPath
        ? 'tlc'
        : leanSpecPath
          ? 'lean'
          : null;

  if (!targetProver) {
    return {
      ok: true,
      requested,
      prover: null,
      status: 'skipped',
      reason: 'No .tla or .lean spec provided for external prover bridge',
    };
  }

  const specPath = targetProver === 'tlc' ? tlaSpecPath : leanSpecPath;
  if (!specPath || !fs.existsSync(specPath)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_SPEC_NOT_FOUND',
      requested,
      prover: targetProver,
      status: 'missing_spec',
      error: `${targetProver.toUpperCase()} bridge requires an existing ${targetProver === 'tlc' ? '.tla' : '.lean'} spec file`,
    };
  }

  const probe = targetProver === 'tlc'
    ? probeTlcProver({ env, proverBinaries })
    : probeLeanProver({ env, proverBinaries });

  if (!probe.available) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_PROVER_UNAVAILABLE',
      requested,
      prover: targetProver,
      status: 'unavailable',
      spec: specPath,
      error: probe.reason,
    };
  }

  const safeEnv = buildProverEnv(env);
  const execCwd = cwd || path.dirname(specPath);

  if (targetProver === 'tlc') {
    const autoCfg = tlaCfgPath || specPath.replace(/\.tla$/i, '.cfg');
    const args = [...probe.prefixArgs];
    if (autoCfg && fs.existsSync(autoCfg)) {
      args.push('-config', autoCfg);
    }
    args.push(specPath);
    const proc = spawnSync(probe.command, args, {
      cwd: execCwd, env: safeEnv, encoding: 'utf8', shell: false, timeout: timeoutMs,
    });
    if (proc.error) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_PROVER_EXEC_FAILED',
        requested,
        prover: 'tlc',
        mode: probe.mode,
        status: 'error',
        spec: specPath,
        error: `Failed to execute TLC: ${proc.error.message}`,
      };
    }
    const parsed = parseTlcOutput(proc.stdout, proc.stderr, proc.status);
    return {
      ...parsed,
      requested,
      prover: 'tlc',
      mode: probe.mode,
      spec: specPath,
      config: autoCfg && fs.existsSync(autoCfg) ? autoCfg : null,
      exit_status: proc.status,
    };
  }

  const proc = spawnSync(probe.command, [...probe.prefixArgs, specPath], {
    cwd: execCwd, env: safeEnv, encoding: 'utf8', shell: false, timeout: timeoutMs,
  });
  if (proc.error) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_PROVER_EXEC_FAILED',
      requested,
      prover: 'lean',
      mode: probe.mode,
      status: 'error',
      spec: specPath,
      error: `Failed to execute Lean 4: ${proc.error.message}`,
    };
  }
  const parsed = parseLeanOutput(proc.stdout, proc.stderr, proc.status);
  return {
    ...parsed,
    requested,
    prover: 'lean',
    mode: probe.mode,
    spec: specPath,
    exit_status: proc.status,
  };
}
