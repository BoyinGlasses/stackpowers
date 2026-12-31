import path from 'node:path';
import {
  normalizeFlagToken,
  resolveCommandName,
  splitShellSegments,
  tokenizeShellWords,
  unescapePosixToken,
} from '../shell-tokens.mjs';

export const SELF_APPROVER_RE = /^(?:self|agent|assistant|bot|ai|auto|llm|claude|codex|agy|gemini|model)$/i;
export const RAW_SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'csh', 'tcsh', 'fish',
  'cmd', 'powershell', 'pwsh', 'wsl', 'busybox',
]);
const INLINE_EVAL_RUNTIMES = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby', 'php']);
const DRIVER_WRAPPER_EXES = new Set(['env', 'command', 'exec', 'nohup', 'timeout', 'sudo']);

export function isForbiddenVerifyDriver(driverRaw) {
  const raw = String(driverRaw || '').trim();
  if (!raw) return false;
  if (/\$\(|`/.test(raw)) return true;
  const segments = splitShellSegments(raw);
  if (segments.length > 1) return true;
  const tokens = tokenizeShellWords(segments[0] || raw);
  if (tokens.length === 0) return false;

  let cmdIdx = 0;
  while (cmdIdx < tokens.length) {
    const tok = tokens[cmdIdx];
    const exe = resolveCommandName(tok);
    if (RAW_SHELL_INTERPRETERS.has(exe)) return true;
    if (DRIVER_WRAPPER_EXES.has(exe)) {
      cmdIdx++;
      while (cmdIdx < tokens.length) {
        const next = tokens[cmdIdx];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next) || next.startsWith('-')) {
          cmdIdx++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  const cmdExe = cmdIdx < tokens.length ? resolveCommandName(tokens[cmdIdx]) : '';
  if (RAW_SHELL_INTERPRETERS.has(cmdExe)) return true;

  for (let i = cmdIdx; i < tokens.length; i++) {
    const rawTok = tokens[i];
    const norm = normalizeFlagToken(rawTok).toLowerCase();
    if (NODE_INLINE_EVAL_FLAGS.has(norm) || /^--(?:eval|print)(?:=|$)/i.test(norm)) return true;
    if (norm === '--command' || norm.startsWith('--command=') || norm === '-encodedcommand' || norm === '-enc' || norm === '-ec') {
      return true;
    }
    if (INLINE_EVAL_RUNTIMES.has(cmdExe)) {
      if (i > cmdIdx && /^-[a-z]*[ep][a-z]*$/i.test(norm)) return true;
      if (cmdExe === 'deno' && i === cmdIdx + 1 && unescapePosixToken(rawTok).toLowerCase() === 'eval') return true;
      if ((cmdExe === 'python' || cmdExe === 'python3' || cmdExe === 'py' || cmdExe === 'php') && (norm === '-c' || norm === '-r')) {
        return true;
      }
    }
  }
  return false;
}

export const NODE_RUNTIME_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C',
  '--env-file', '--env-file-if-exists', '--input-type', '--redirect-warnings', '--diagnostic-dir',
  '--cpu-prof-dir', '--heap-prof-dir', '--config', '-c', '--preload', '--inspect', '--inspect-brk',
  '--title', '--max-old-space-size', '--openssl-config', '--icu-data-dir',
  '--heapsnapshot-near-heap-limit', '--test-name-pattern', '--test-reporter',
  '--test-reporter-destination', '--test-shard',
]);
export const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
export const PKG_RUNNER_VALUE_FLAGS = new Set([
  '-p', '--package', '-c', '--call', '--shell', '--prefix', '--cwd', '--config', '--dir',
  '-C', '-F', '--filter', '-w', '--workspace', '--userconfig', '--cache', '--registry',
]);
export const SP_VALUE_FLAGS = new Set([
  '--contract', '--repo', '--out', '--file', '--md-out', '--md', '--in', '--driver',
  '--approved-by', '--goal', '--intent', '--stage', '--next-step', '--verdict', '--actor',
  '--scenario', '--expected', '--observed', '--command', '--exit-status', '--id', '--prompt',
  '--endpoint', '--rigor', '--route', '--allow-paths', '--denied-paths', '--owner',
  '--emit-mermaid', '--graph', '--report', '--model', '--mermaid', '--root', '--scope',
  '--task', '--worktree', '--worktree-root', '--profile', '--surface', '--run', '--since',
  '--base', '--head', '--diff-base', '--base-dir', '--receipt', '--receipts', '--checkpoint',
  '--ledger', '--history', '--tier', '--filter', '--worker', '--reviewer', '--explorer',
  '--paths', '--note', '--reason', '--target', '--authority', '--ci',
  '--bridge', '--max-states', '--tla-cfg', '--replay-driver', '--plan', '--design',
  '--design-out', '--trunk', '--integration-branch', '--candidates', '--arena',
  '--perf-cmd', '--trials', '--kind', '--from-glob', '--forbid-import', '--package',
  '--pattern', '--prefer', '--glob', '--message', '--positive-sample', '--negative-sample',
  '--transcript',
]);

const SWARM_MUTATE_SUBS = ['configure', 'prepare', 'exec', 'run', 'cancel', 'recover', 'steer', 'merge'];
const ARENA_MUTATE_SUBS = ['prepare', 'evaluate', 'cleanup'];
const AUTHORIZED_SP_STATE_TOP_CMDS = new Set(['init', 'graph', 'task', 'plan', 'arena', 'learn', 'swarm']);

function isSpBinToken(raw) {
  const tok = unescapePosixToken(String(raw || '').trim()).toLowerCase();
  return tok === 'sp' || tok === 'stackpowers' || /^stackpowers@/.test(tok) || /(?:^|[\\/])sp\.mjs$/i.test(tok);
}

function scanRunnerTarget(rest, startIdx) {
  for (let i = startIdx; i < rest.length; i++) {
    const t = normalizeFlagToken(rest[i]);
    if (t === '--') return rest[i + 1] && isSpBinToken(rest[i + 1]) ? rest.slice(i + 2) : null;
    if (t.startsWith('-')) {
      if (!t.includes('=') && PKG_RUNNER_VALUE_FLAGS.has(t)) i++;
      continue;
    }
    return isSpBinToken(rest[i]) ? rest.slice(i + 1) : null;
  }
  return null;
}

export function extractSpCliArgs(exe, rest) {
  if (!Array.isArray(rest)) return null;
  if (exe === 'sp') return rest;

  if (exe === 'node' || exe === 'nodejs' || exe === 'bun' || exe === 'deno') {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        return rest[i + 1] && /(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[i + 1]))
          ? rest.slice(i + 2)
          : null;
      }
      if (NODE_INLINE_EVAL_FLAGS.has(t) || /^--(?:eval|print)=/.test(t)) return null;
      if (t.startsWith('-')) {
        if (!t.includes('=') && NODE_RUNTIME_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      const lower = unescapePosixToken(t).toLowerCase();
      if ((exe === 'deno' || exe === 'bun') && lower === 'run') continue;
      if (exe === 'deno' && lower === 'eval') return null;
      if (/(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[i]))) return rest.slice(i + 1);
      // Fallback: an unknown runtime value flag may have preceded sp.mjs.
      for (let j = i + 1; j < rest.length; j++) {
        if (NODE_INLINE_EVAL_FLAGS.has(normalizeFlagToken(rest[j - 1]))) break;
        if (/(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[j]))) return rest.slice(j + 1);
      }
      return null;
    }
    return null;
  }

  if (exe === 'npx' || exe === 'bunx') return scanRunnerTarget(rest, 0);

  if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn') {
    let subIdx = -1;
    let sub = '';
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') break;
      if (t.startsWith('-')) {
        if (!t.includes('=') && PKG_RUNNER_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      sub = unescapePosixToken(t).toLowerCase();
      subIdx = i;
      break;
    }
    const isExecSub =
      (exe === 'npm' && (sub === 'exec' || sub === 'x')) ||
      ((exe === 'pnpm' || exe === 'yarn') && (sub === 'dlx' || sub === 'exec'));
    return isExecSub && subIdx >= 0 ? scanRunnerTarget(rest, subIdx + 1) : null;
  }

  return null;
}

// Inspect direct and wrapped `sp` CLI invocations (node/nodejs/bun/deno/npx/npm exec/pnpm dlx|exec/yarn dlx|exec/bunx).
export function inspectSpCliCommand(exe, rest) {
  const args = extractSpCliArgs(exe, rest);
  if (!args || args.length === 0) return null;
  const flagValues = (names) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      const m = /^--([a-z-]+)(?:=(.*))?$/i.exec(normalizeFlagToken(args[i]));
      if (!m || !names.includes(m[1].toLowerCase())) continue;
      const value = m[2] !== undefined ? m[2] : args[i + 1];
      if (typeof value === 'string' && value.trim() && (m[2] !== undefined || !value.startsWith('-'))) {
        out.push(value.trim());
      }
    }
    return out;
  };
  const hasFlag = (name) => args.some((raw) => {
    const m = /^--([a-z-]+)(?:=(.*))?$/i.exec(normalizeFlagToken(raw));
    if (!m || m[1].toLowerCase() !== name) return false;
    return m[2] !== undefined ? !/^(?:false|0|no)$/i.test(m[2].trim()) : true;
  });
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const raw = normalizeFlagToken(args[i]);
    if (raw === '--') break;
    if (raw.startsWith('-')) {
      if (!raw.includes('=') && SP_VALUE_FLAGS.has(raw.toLowerCase())) i++;
      continue;
    }
    positionals.push(unescapePosixToken(raw).toLowerCase());
    if (positionals.length >= 2) break;
  }
  const normArgs = args.map((t) => unescapePosixToken(t).toLowerCase());
  const hasSingle = (a) => positionals[0] === a;
  const hasPair = (a, b) =>
    (positionals[0] === a && positionals[1] === b) ||
    normArgs.some((t, i) => t === a && normArgs[i + 1] === b);
  const contract = flagValues(['contract'])[0] || null;
  const repo = flagValues(['repo'])[0] || null;
  const dryRun = hasFlag('dry-run');
  const joinRepo = (p) => (repo && !path.isAbsolute(p) ? path.join(repo, p).replace(/\\/g, '/') : p);
  const joinDefault = (...parts) => path.join(repo || '.', ...parts).replace(/\\/g, '/');
  const outPaths = flagValues(['out', 'file', 'md-out', 'md', 'emit-mermaid']).map(joinRepo);

  if (hasPair('contract', 'revise')) return { kind: 'contract-revise', contract, repo };
  if (hasPair('contract', 'close')) return { kind: 'contract-close', contract, repo };
  if (hasPair('evidence', 'create')) {
    return { kind: 'evidence-create', out: flagValues(['out', 'file'])[0] || null, contract, repo };
  }
  if (hasPair('contract', 'init')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'contract.json')])
      : outPaths;
    return { kind: 'contract-init', outPaths: paths, mutates: !dryRun || paths.length > 0, contract, repo };
  }
  if (hasSingle('init')) {
    const paths = !dryRun ? [...outPaths, joinDefault('.git', 'info', 'exclude')] : outPaths;
    return { kind: 'init', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('verify', 'run')) {
    const drivers = [];
    for (let i = 0; i < args.length; i++) {
      const m = /^--driver(?:=(.*))?$/i.exec(normalizeFlagToken(args[i]));
      if (!m) continue;
      const val = m[1] !== undefined ? m[1] : args[i + 1];
      if (typeof val === 'string' && val.trim()) {
        if (m[1] !== undefined || !SP_VALUE_FLAGS.has(val.trim().toLowerCase())) {
          drivers.push(val.trim());
        }
      }
    }
    const forbiddenDriver = drivers.find((d) => isForbiddenVerifyDriver(d)) || null;
    if (forbiddenDriver) {
      return {
        kind: 'verify-run',
        outPaths,
        mutates: true,
        spAuthorized: false,
        blocked: true,
        spBlockedKind: 'verify-driver-forbidden',
        driver: forbiddenDriver,
        contract,
        repo,
      };
    }
    return { kind: 'verify-run', outPaths, mutates: !dryRun || outPaths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('verify', 'scaffold')) {
    const id = flagValues(['id'])[0] || `${flagValues(['surface'])[0] || 'cli'}-verify`;
    const paths = [...outPaths];
    if (!dryRun) {
      if (paths.length === 0) paths.push(joinDefault('.stackpowers', 'verifiers', `${id}.mjs`));
      if (hasFlag('update-feature-map')) paths.push(joinDefault('.stackpowers', 'feature-map.json'));
    }
    return { kind: 'verify-scaffold', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('plan', 'init')) {
    const designArg = flagValues(['design', 'design-out'])[0];
    const paths = [...outPaths];
    if (!dryRun) {
      if (paths.length === 0) paths.push(joinDefault('.stackpowers', 'plan.json'));
      paths.push(designArg ? joinRepo(designArg) : joinDefault('.stackpowers', 'design.md'));
    }
    return { kind: 'plan-init', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('plan', 'to-graph')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'task-graph.json')])
      : outPaths;
    return { kind: 'plan-to-graph', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  const arenaMutateSub = ARENA_MUTATE_SUBS.find((s) => hasPair('arena', s));
  if (arenaMutateSub) {
    const paths = [...outPaths];
    if (!dryRun && paths.length === 0) paths.push(joinDefault('.stackpowers', 'arena'));
    return { kind: `arena-${arenaMutateSub}`, outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('learn', 'add')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'invariants.json')])
      : outPaths;
    return { kind: 'learn-add', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('checkpoint', 'save')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'checkpoint.json')])
      : outPaths;
    return { kind: 'checkpoint-save', outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (hasPair('garden', 'audit')) {
    const paths = [...outPaths];
    if (hasFlag('save') && !dryRun) paths.push(joinDefault('.stackpowers', 'gardening-queue.json'));
    return { kind: 'garden-audit', outPaths: paths, mutates: paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (
    hasPair('eval', 'run') || hasPair('eval', 'baseline') || hasPair('eval', 'ablate-prose') ||
    hasSingle('pr-packet') || hasPair('context', 'compile') || hasSingle('ketchup') ||
    hasPair('verify', 'statechart-check') || hasPair('swarm', 'explore') ||
    hasPair('trace', 'diagnose')
  ) {
    return {
      kind: positionals.slice(0, 2).join('-') || 'sp-out',
      outPaths,
      mutates: outPaths.length > 0,
      spAuthorized: hasPair('swarm', 'explore'),
      contract,
      repo,
    };
  }
  const graphMutate =
    hasPair('task', 'transition') || hasPair('graph', 'hold') || hasPair('graph', 'invalidate');
  const swarmMutateSub = !graphMutate ? SWARM_MUTATE_SUBS.find((s) => hasPair('swarm', s)) : null;
  if (graphMutate || swarmMutateSub) {
    const graphArg = flagValues(['graph'])[0];
    const paths = [...outPaths];
    if (!dryRun) paths.push(graphArg ? joinRepo(graphArg) : joinDefault('.stackpowers', 'task-graph.json'));
    const kind = swarmMutateSub ? `swarm-${swarmMutateSub}` : (positionals.slice(0, 2).join('-') || 'graph-mutate');
    return { kind, outPaths: paths, mutates: !dryRun || paths.length > 0, spAuthorized: true, contract, repo };
  }
  if (AUTHORIZED_SP_STATE_TOP_CMDS.has(positionals[0]) && outPaths.length > 0) {
    return {
      kind: positionals.slice(0, 2).join('-') || positionals[0],
      outPaths,
      mutates: true,
      spAuthorized: true,
      contract,
      repo,
    };
  }
  if (outPaths.length > 0) return { kind: 'sp-out', outPaths, mutates: true, contract, repo };
  return null;
}

// `sp contract revise` is out-of-band only: recognize every invocation
// (direct or via runtime/package wrappers) so PreToolUse denies it.
export function parseContractRevise(exe, rest) {
  const sp = inspectSpCliCommand(exe, rest);
  if (!sp || sp.kind !== 'contract-revise') return null;
  return { approved: false, contract: sp.contract, repo: sp.repo };
}

export function collectSpCliFileRefs(exe, rest, push) {
  const spCmd = inspectSpCliCommand(exe, rest);
  if (!spCmd) return null;
  if (spCmd.kind === 'contract-revise' || spCmd.kind === 'contract-close') {
    const target = spCmd.contract
      ? (spCmd.repo && !path.isAbsolute(spCmd.contract) ? path.join(spCmd.repo, spCmd.contract) : spCmd.contract)
      : path.join(spCmd.repo || '.', '.stackpowers', 'contract.json');
    push(target, true, false, {
      ...(spCmd.kind === 'contract-revise' ? { contractRevise: true } : {}),
      spBlockedKind: spCmd.kind,
    });
    return true;
  }
  if (spCmd.kind === 'evidence-create') {
    const target = spCmd.out
      ? (spCmd.repo && !path.isAbsolute(spCmd.out) ? path.join(spCmd.repo, spCmd.out) : spCmd.out)
      : path.join(spCmd.repo || '.', '.stackpowers', 'receipt.json');
    push(target, true, false, { spBlockedKind: 'evidence-create' });
    return true;
  }
  if (spCmd.spBlockedKind === 'verify-driver-forbidden') {
    const target = spCmd.outPaths?.[0] || path.join(spCmd.repo || '.', '.stackpowers', 'receipt.json');
    push(target, true, false, { spBlockedKind: 'verify-driver-forbidden', spDriver: spCmd.driver || '' });
    return true;
  }
  const extra = spCmd.spAuthorized ? { spAuthorized: true } : null;
  for (const outPath of spCmd.outPaths || []) {
    push(outPath, true, false, extra);
  }
  return Boolean(spCmd.mutates || (spCmd.outPaths && spCmd.outPaths.length > 0));
}
