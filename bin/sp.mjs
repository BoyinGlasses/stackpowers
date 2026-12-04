#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '../tools/lib/manifest-validator.mjs';
import { routePreflight } from '../tools/lib/trigger-lint.mjs';
import { checkFreshness, createReceipt, validateReceipt } from '../tools/lib/evidence.mjs';
import { evaluateGate } from '../tools/lib/gate.mjs';
import { reviewScope } from '../tools/lib/scope-diff.mjs';
import { runVerifier } from '../tools/lib/verifier-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const FUTURE_COMMANDS = new Set([
  'checkpoint',
  'context',
  'budget',
  'task',
  'graph',
  'integration',
  'eval',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function readJsonFile(filePath, baseDir = null) {
  let abs = path.resolve(filePath);
  if (!fs.existsSync(abs) && baseDir && !path.isAbsolute(filePath)) {
    const alt = path.resolve(baseDir, filePath);
    if (fs.existsSync(alt)) abs = alt;
  }
  if (!fs.existsSync(abs)) {
    throw new Error(`File not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function resolveOptionalRepoDir(flags, jsonMode, cmdName) {
  if (flags.repo === undefined) return null;
  if (typeof flags.repo !== 'string' || !flags.repo.trim()) {
    emit({ ok: false, error: `${cmdName} --repo requires a valid directory path` }, jsonMode, [
      `Error: --repo requires a valid directory path`,
    ]);
    process.exit(2);
  }
  const resolved = path.resolve(flags.repo);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    emit(
      { ok: false, error: `Repository directory does not exist: ${flags.repo}`, repo: resolved },
      jsonMode,
      [`Error: Repository directory does not exist: ${flags.repo}`],
    );
    process.exit(2);
  }
  return resolved;
}

function requireNonEmptyFlag(flags, name, jsonMode, cmdName) {
  if (flags[name] === undefined) return null;
  if (typeof flags[name] !== 'string' || !flags[name].trim()) {
    emit({ ok: false, error: `${cmdName} --${name} requires a non-empty value` }, jsonMode, [
      `Error: --${name} requires a non-empty value`,
    ]);
    process.exit(2);
  }
  return flags[name].trim();
}

function emit(result, jsonMode, humanLines = []) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const line of humanLines) {
      process.stdout.write(`${line}\n`);
    }
  }
}

function usageText() {
  return [
    'Usage: node bin/sp.mjs <command> [subcommand] [--json] [options]',
    '',
    'Implemented commands:',
    '  validate [--root <dir>] [--strict] [--json]',
    '  route-preflight --prompt <text> [--repo <dir>] [--root <dir>] [--host <name>] [--json]',
    '  evidence create [options] [--out <path>] [--json]',
    '  evidence validate --receipt <path> [--base-dir <dir>] [--json]',
    '  evidence check-freshness --receipt <path> [--contract <path>] [--repo <dir>] [--head <sha>] [--verifier-path <p>] [--verifier-rev <rev>] [--json]',
    '  gate evaluate --contract <path> --receipt <path> [--repo <dir>] [--head <sha>] [--diff <path>] [--diff-base <ref>] [--history <path>] [--base-dir <dir>] [--json]',
    '  scope review --contract <path> [--base <ref>] [--head <ref>] [--repo <dir>] [--diff <path>] [--json]',
    '  verify run [--driver <path>] [--negative-control <path>] [--contract <path>] [--feature-map <path>] [--repo <dir>] [--out <path>] [--actor <name>] [--scenario <name>] [--json]',
  ].join('\n');
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const jsonMode = Boolean(flags.json);
  const cmd = positionals[0];
  const sub = positionals[1];

  if (flags.help && !cmd) {
    process.stdout.write(`${usageText()}\n`);
    process.exit(0);
  }

  if (!cmd) {
    emit({ ok: false, error: 'Missing command', usage: usageText() }, jsonMode, [usageText()]);
    process.exit(2);
  }

  if (FUTURE_COMMANDS.has(cmd)) {
    const payload = {
      ok: false,
      status: 'UNIMPLEMENTED',
      command: cmd,
      message: `Command "${cmd}" is reserved for a later milestone (M2-M5) and is not implemented in M1.`,
    };
    emit(payload, jsonMode, [`[UNIMPLEMENTED] ${payload.message}`]);
    process.exit(2);
  }

  try {
    if (cmd === 'validate') {
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'validate') || DEFAULT_ROOT;
      const strict = Boolean(flags.strict);
      const res = validateBundle({ rootDir, strict });
      emit(res, jsonMode, [
        `validate (${res.root}): ${res.valid ? 'PASS' : 'FAIL'} (errors=${res.errors.length}, warnings=${res.warnings.length}, skills=${res.skillsCount}, capabilities=${res.capabilitiesCount})`,
        ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ...res.warnings.map((w) => `  WARN  [${w.code}] ${w.message}`),
      ]);
      process.exit(res.valid ? 0 : 1);
    }

    if (cmd === 'route-preflight') {
      if (typeof flags.prompt !== 'string') {
        emit({ ok: false, error: 'route-preflight requires --prompt <text>' }, jsonMode, ['Error: --prompt <text> is required']);
        process.exit(2);
      }
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'route-preflight') || DEFAULT_ROOT;
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'route-preflight');
      const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'route-preflight');
      const res = routePreflight({ prompt: flags.prompt, repoDir, rootDir, host });
      emit(res, jsonMode, [
        `route-preflight: route=${res.route} rigor=${res.rigor} write_allowed=${res.write_allowed} endpoint=${res.endpoint} clarification_needed=${res.clarification_needed}`,
        ...res.ambiguity_reasons.map((r) => `  AMBIGUITY: ${r}`),
        ...res.notes.map((n) => `  NOTE: ${n}`),
      ]);
      process.exit(flags.prompt.trim() ? 0 : 2);
    }

    if (cmd === 'evidence') {
      if (sub === 'create') {
        const requiredFlags = ['contract-id', 'verifier-id', 'scenario', 'command', 'expected', 'observed', 'verdict', 'actor'];
        const missing = requiredFlags.filter((k) => typeof flags[k] !== 'string' || !flags[k].trim());
        if (missing.length > 0 || flags['exit-status'] === undefined) {
          const msg = `Missing required flags for evidence create: ${[...missing, ...(flags['exit-status'] === undefined ? ['exit-status'] : [])].join(', ')}`;
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          process.exit(2);
        }
        const exitNum = Number(flags['exit-status']);
        const receipt = createReceipt({
          contractId: flags['contract-id'],
          contractRevision: flags['contract-revision'] ? Number(flags['contract-revision']) : 1,
          artifactKind: typeof flags['artifact-kind'] === 'string' ? flags['artifact-kind'] : 'git-commit',
          artifactIdentity: typeof flags['artifact-identity'] === 'string' ? flags['artifact-identity'] : null,
          repoDir: typeof flags.repo === 'string' ? flags.repo : null,
          verifierId: flags['verifier-id'],
          verifierRevision: typeof flags['verifier-revision'] === 'string' ? flags['verifier-revision'] : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          scenario: flags.scenario,
          properties: typeof flags.properties === 'string' ? flags.properties.split(',').map((s) => s.trim()).filter(Boolean) : ['functional-correctness'],
          environment: typeof flags.environment === 'string' ? flags.environment : `${process.platform} node ${process.version}`,
          command: flags.command,
          exitStatus: Number.isNaN(exitNum) ? String(flags['exit-status']) : exitNum,
          expected: flags.expected,
          observed: flags.observed,
          artifacts: typeof flags.artifacts === 'string' ? flags.artifacts.split(',').map((s) => s.trim()).filter(Boolean) : [],
          verdict: flags.verdict,
          actor: flags.actor,
        });

        const baseDir = typeof flags['base-dir'] === 'string' ? path.resolve(flags['base-dir']) : (typeof flags.repo === 'string' ? path.resolve(flags.repo) : process.cwd());
        const validation = validateReceipt(receipt, { baseDir });

        if (typeof flags.out === 'string') {
          const outAbs = path.resolve(flags.out);
          fs.mkdirSync(path.dirname(outAbs), { recursive: true });
          fs.writeFileSync(outAbs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
        }

        const outPayload = { valid: validation.valid, receipt, errors: validation.errors };
        emit(outPayload, jsonMode, [
          `evidence create: valid=${validation.valid} verdict=${receipt.verdict}${typeof flags.out === 'string' ? ` out=${flags.out}` : ''}`,
          ...validation.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        process.exit(validation.valid ? 0 : 1);
      }

      if (sub === 'validate') {
        if (typeof flags.receipt !== 'string') {
          emit({ ok: false, error: 'evidence validate requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          process.exit(2);
        }
        const receipt = readJsonFile(flags.receipt);
        const baseDir = typeof flags['base-dir'] === 'string' ? path.resolve(flags['base-dir']) : path.dirname(path.resolve(flags.receipt));
        const res = validateReceipt(receipt, { baseDir });
        emit(res, jsonMode, [
          `evidence validate: valid=${res.valid} verdict=${res.verdict} pass_eligible=${res.pass_eligible}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        process.exit(res.valid ? 0 : 1);
      }

      if (sub === 'check-freshness') {
        if (typeof flags.receipt !== 'string') {
          emit({ ok: false, error: 'evidence check-freshness requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          process.exit(2);
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'evidence check-freshness');
        const receipt = readJsonFile(flags.receipt);
        const contract = typeof flags.contract === 'string' ? readJsonFile(flags.contract) : null;
        const res = checkFreshness({
          receipt,
          contract,
          repoDir,
          headSha: typeof flags.head === 'string' ? flags.head : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          verifierRevision: typeof flags['verifier-rev'] === 'string' ? flags['verifier-rev'] : null,
        });
        emit(res, jsonMode, [
          `evidence check-freshness: fresh=${res.fresh} justified=${res.justified}`,
          ...res.mismatches.map((m) => `  MISMATCH [${m.field}] ${m.message}`),
        ]);
        process.exit(res.fresh ? 0 : 1);
      }

      emit({ ok: false, error: `Unknown evidence subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown evidence subcommand: ${sub || '(none)'}`]);
      process.exit(2);
    }

    if (cmd === 'gate') {
      if (sub !== 'evaluate') {
        emit({ ok: false, error: `Unknown gate subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown gate subcommand: ${sub || '(none)'}`]);
        process.exit(2);
      }
      if (typeof flags.contract !== 'string' || typeof flags.receipt !== 'string') {
        emit({ ok: false, error: 'gate evaluate requires --contract <path> and --receipt <path>' }, jsonMode, [
          'Error: --contract <path> and --receipt <path> are required',
        ]);
        process.exit(2);
      }
      if (flags['diff-base'] !== undefined && (typeof flags['diff-base'] !== 'string' || !flags['diff-base'].trim())) {
        emit({ ok: false, error: 'gate evaluate --diff-base requires a non-empty git ref' }, jsonMode, [
          'Error: --diff-base requires a non-empty git ref',
        ]);
        process.exit(2);
      }
      if (flags.diff !== undefined && (typeof flags.diff !== 'string' || !flags.diff.trim())) {
        emit({ ok: false, error: 'gate evaluate --diff requires a non-empty file path' }, jsonMode, [
          'Error: --diff requires a non-empty file path',
        ]);
        process.exit(2);
      }
      if (flags.history !== undefined && (typeof flags.history !== 'string' || !flags.history.trim())) {
        emit({ ok: false, error: 'gate evaluate --history requires a non-empty file path' }, jsonMode, [
          'Error: --history requires a non-empty file path',
        ]);
        process.exit(2);
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'gate evaluate');
      const contract = readJsonFile(flags.contract);
      const receipt = readJsonFile(flags.receipt);
      const diffText = typeof flags.diff === 'string' ? fs.readFileSync(path.resolve(flags.diff), 'utf8') : null;
      const history = typeof flags.history === 'string' ? readJsonFile(flags.history) : null;
      const baseDir =
        typeof flags['base-dir'] === 'string'
          ? path.resolve(flags['base-dir'])
          : repoDir || path.dirname(path.resolve(flags.receipt));

      const res = evaluateGate({
        contract,
        receipt,
        repoDir,
        headSha: typeof flags.head === 'string' ? flags.head : null,
        verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
        verifierRevision: typeof flags['verifier-rev'] === 'string' ? flags['verifier-rev'] : null,
        diffText,
        diffBase: typeof flags['diff-base'] === 'string' ? flags['diff-base'] : null,
        history,
        baseDir,
        gateChangeApprovedBy: typeof flags['approved-by'] === 'string' ? flags['approved-by'] : null,
      });

      emit(res, jsonMode, [
        `gate evaluate: verdict=${res.verdict} exit=${res.exitCode}${res.action_required ? ` action_required=${res.action_required}` : ''}`,
        ...res.violations.map((v) => `  VIOLATION [${v.code}] ${v.message || v.detail || ''}`),
      ]);
      process.exit(res.exitCode);
    }

    if (cmd === 'scope') {
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'scope',
          message: 'Bare "sp scope" requires a subcommand; use "sp scope review --contract <path>".',
        };
        emit(payload, jsonMode, [payload.message]);
        process.exit(2);
      }
      if (sub !== 'review') {
        emit({ ok: false, error: `Unknown scope subcommand: ${sub}` }, jsonMode, [`Unknown scope subcommand: ${sub}`]);
        process.exit(2);
      }
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'scope review');
      if (!contractArg) {
        emit({ ok: false, error: 'scope review requires --contract <path>' }, jsonMode, [
          'Error: --contract <path> is required',
        ]);
        process.exit(2);
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'scope review');
      const base = requireNonEmptyFlag(flags, 'base', jsonMode, 'scope review');
      const head = requireNonEmptyFlag(flags, 'head', jsonMode, 'scope review');
      const diffArg = requireNonEmptyFlag(flags, 'diff', jsonMode, 'scope review');

      const contract = readJsonFile(contractArg, repoDir);
      let diffText = null;
      if (diffArg) {
        let diffAbs = path.resolve(diffArg);
        if (!fs.existsSync(diffAbs) && repoDir && !path.isAbsolute(diffArg)) {
          const alt = path.resolve(repoDir, diffArg);
          if (fs.existsSync(alt)) diffAbs = alt;
        }
        if (!fs.existsSync(diffAbs)) {
          throw new Error(`Diff file not found: ${diffArg}`);
        }
        diffText = fs.readFileSync(diffAbs, 'utf8');
      }

      const resolvedContractAbs = path.resolve(contractArg);
      const contractParent = path.dirname(resolvedContractAbs);
      const fallbackRepoDir =
        path.basename(contractParent) === '.stackpowers'
          ? path.dirname(contractParent)
          : contractParent;

      const res = reviewScope({
        contract,
        repoDir: repoDir || fallbackRepoDir,
        base,
        head,
        diffText,
      });
      emit(res, jsonMode, [
        `scope review: verdict=${res.verdict} missing=${res.missing?.length ?? 0} extra=${res.extra?.length ?? 0} misunderstood=${res.misunderstood?.length ?? 0} weakening=${res.threshold_weakening?.length ?? 0} blast=${res.blast_radius?.length ?? 0} deferred=${res.deferred_suggestions?.length ?? 0}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
      ]);
      process.exit(res.exitCode);
    }

    if (cmd === 'verify') {
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'verify',
          message: 'Bare "sp verify" requires a subcommand; use "sp verify run --driver <path>".',
        };
        emit(payload, jsonMode, [payload.message]);
        process.exit(2);
      }
      if (sub !== 'run') {
        emit({ ok: false, error: `Unknown verify subcommand: ${sub}` }, jsonMode, [`Unknown verify subcommand: ${sub}`]);
        process.exit(2);
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify run');
      const driverPath = requireNonEmptyFlag(flags, 'driver', jsonMode, 'verify run');
      const negativeControlPath = requireNonEmptyFlag(flags, 'negative-control', jsonMode, 'verify run');
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'verify run');
      const featureMapArg = requireNonEmptyFlag(flags, 'feature-map', jsonMode, 'verify run');
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'verify run');
      const actor = requireNonEmptyFlag(flags, 'actor', jsonMode, 'verify run') || 'verifier-runner';
      const scenario = requireNonEmptyFlag(flags, 'scenario', jsonMode, 'verify run');

      const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;
      const featureMap = featureMapArg ? readJsonFile(featureMapArg, repoDir) : null;

      const res = runVerifier({
        driverPath,
        negativeControlPath,
        contract,
        featureMap,
        repoDir,
        outPath,
        actor,
        scenario,
      });
      emit(res, jsonMode, [
        `verify run: verdict=${res.verdict}${res.negative_control ? ` negative_control_caught=${res.negative_control_caught}` : ''}${res.log_path ? ` log=${res.log_path}` : ''}${res.receipt_path ? ` receipt=${res.receipt_path}` : ''}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
      ]);
      process.exit(res.exitCode);
    }

    emit({ ok: false, error: `Unknown command: ${cmd}` }, jsonMode, [`Unknown command: ${cmd}`, usageText()]);
    process.exit(2);
  } catch (err) {
    emit({ ok: false, error: err.message }, jsonMode, [`Error: ${err.message}`]);
    process.exit(2);
  }
}

main();
