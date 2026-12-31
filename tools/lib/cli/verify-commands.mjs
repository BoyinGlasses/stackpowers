import fs from 'node:fs';
import path from 'node:path';
import { evaluateGate, evaluateGateReceipts, loadReceiptSet } from '../gate.mjs';
import { reviewScope } from '../scope-diff.mjs';
import { checkVerifierDrift, resolveContractDriverOptions, runSurfaces, runVerifier } from '../verifier-runner.mjs';
import { runFaultProbe } from '../fault-probe.mjs';
import { checkStatechartPreservation } from '../statechart-check.mjs';
import { scaffoldVerifier } from '../verifier/scaffold.mjs';
import { bisectPolluter } from '../verifier/bisect-polluter.mjs';
import { loadCheckpoint, reconcileCheckpoint, saveCheckpoint } from '../checkpoint.mjs';
import {
  emit, emitCommandHelp, inferGitRepoFromStateFile, parseIntFlag, readJsonFile,
  requireNonEmptyFlag, resolveOptionalRepoDir, resolveRepoRelativePath,
} from './helpers.mjs';

const VERIFY_RUN_FLAGS = new Set([
  'driver', 'runtime', 'doctor', 'cleanup', 'negative-control', 'contract',
  'feature-map', 'repo', 'out', 'surface', 'run', 'actor', 'scenario',
  'dry-run', 'json', 'help',
]);

const VERIFY_BISECT_FLAGS = new Set([
  'target', 'candidates', 'dir', 'cmd', 'reset-cmd', 'repo', 'timeout-ms',
  'dry-run', 'json', 'help',
]);

export async function handleVerifyCommand({ cmd, sub, flags, jsonMode, dryRun }) {
    if (cmd === 'gate') {
      if (sub !== 'evaluate') {
        emit({ ok: false, error: `Unknown gate subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown gate subcommand: ${sub || '(none)'}`]);
        return 2;
      }
      if (typeof flags.contract !== 'string' || (typeof flags.receipt !== 'string' && typeof flags.receipts !== 'string')) {
        const hint = 'node bin/sp.mjs gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json';
        emit({ ok: false, error: 'gate evaluate requires --contract <path> and --receipt <path> (or --receipts <dir|list>)', hint }, jsonMode, [
          'Error: --contract <path> and --receipt <path> are required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      if (flags['diff-base'] !== undefined && (typeof flags['diff-base'] !== 'string' || !flags['diff-base'].trim())) {
        emit({ ok: false, error: 'gate evaluate --diff-base requires a non-empty git ref' }, jsonMode, [
          'Error: --diff-base requires a non-empty git ref',
        ]);
        return 2;
      }
      if (flags.diff !== undefined && (typeof flags.diff !== 'string' || !flags.diff.trim())) {
        emit({ ok: false, error: 'gate evaluate --diff requires a non-empty file path' }, jsonMode, [
          'Error: --diff requires a non-empty file path',
        ]);
        return 2;
      }
      if (flags.history !== undefined && (typeof flags.history !== 'string' || !flags.history.trim())) {
        emit({ ok: false, error: 'gate evaluate --history requires a non-empty file path' }, jsonMode, [
          'Error: --history requires a non-empty file path',
        ]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'gate evaluate');
      const contract = readJsonFile(resolveRepoRelativePath(flags.contract, repoDir));
      const receiptSet = typeof flags.receipts === 'string'
        ? loadReceiptSet(flags.receipts.split(',').map((p) => resolveRepoRelativePath(p.trim(), repoDir)).filter(Boolean).join(','))
        : null;
      const receiptPath = receiptSet ? null : resolveRepoRelativePath(flags.receipt, repoDir);
      const receipt = receiptSet ? null : readJsonFile(receiptPath);
      const diffText = typeof flags.diff === 'string' ? fs.readFileSync(path.resolve(flags.diff), 'utf8') : null;
      const history = typeof flags.history === 'string' ? readJsonFile(flags.history) : null;
      if (flags.history !== undefined && !Array.isArray(history)) {
        throw new Error('gate evaluate --history requires a JSON array of attempts');
      }
      for (const [index, entry] of (history ?? []).entries()) {
        if (typeof entry?.premise !== 'string' || !entry.premise.trim() ||
            (entry.gate !== undefined && (typeof entry.gate !== 'string' || !entry.gate.trim()))) {
          throw new Error(`gate evaluate --history[${index}] requires a non-empty premise and optional gate name`);
        }
        const probe = entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true;
        if (entry.premise_holds !== undefined) {
          if (!probe || typeof entry.premise_holds !== 'boolean') {
            throw new Error(`gate evaluate --history[${index}] requires premise_holds to be a boolean on a premise test`);
          }
          if (entry.verdict === undefined) continue;
          if (entry.verdict !== (entry.premise_holds ? 'PASS' : 'FAIL')) {
            throw new Error(`gate evaluate --history[${index}] verdict conflicts with premise_holds`);
          }
        }
        if (!['PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE'].includes(entry.verdict)) {
          throw new Error(`gate evaluate --history[${index}] requires PASS, FAIL, BLOCKED or INCONCLUSIVE`);
        }
      }
      const baseDir =
        typeof flags['base-dir'] === 'string'
          ? path.resolve(flags['base-dir'])
          : repoDir || (receiptSet ? null : path.dirname(receiptPath));

      const res = (receiptSet ? evaluateGateReceipts : evaluateGate)({
        contract,
        receipt,
        receipts: receiptSet,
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
        ...(res.uncovered_surfaces?.length ? [`  UNCOVERED ${res.uncovered_surfaces.join(', ')}`] : []),
        ...(res.failed_surfaces?.length ? [`  FAILED ${res.failed_surfaces.join(', ')}`] : []),
        ...res.violations.map((v) => `  VIOLATION [${v.code}] ${v.message || v.detail || ''}`),
      ]);
      return res.exitCode;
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
        return 2;
      }
      if (sub !== 'review') {
        emit({ ok: false, error: `Unknown scope subcommand: ${sub}` }, jsonMode, [`Unknown scope subcommand: ${sub}`]);
        return 2;
      }
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'scope review');
      if (!contractArg) {
        emit({ ok: false, error: 'scope review requires --contract <path>' }, jsonMode, [
          'Error: --contract <path> is required',
        ]);
        return 2;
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
      return res.exitCode;
    }

    if (cmd === 'verify') {
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'verify',
          message: 'Bare "sp verify" requires a subcommand; use scaffold|run|fault-probe|check-drift|statechart-check|bisect-polluter.',
          hint: 'node bin/sp.mjs verify run --driver verify/run.mjs --json',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      if (sub === 'scaffold') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify scaffold');
        const surface = requireNonEmptyFlag(flags, 'surface', jsonMode, 'verify scaffold') || 'cli';
        const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'verify scaffold');
        const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'verify scaffold');
        const res = scaffoldVerifier({
          repoDir,
          surface,
          id,
          outPath,
          updateFeatureMap: Boolean(flags['update-feature-map']),
          force: Boolean(flags.force),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `verify scaffold: id=${res.id} surface=${res.surface} driver=${res.driver_path} neg=${res.negative_control_path}${res.dry_run ? ' (dry-run)' : ''}`
            : `verify scaffold: ${res.verdict || 'BLOCKED'}${res.code ? ` [${res.code}]` : ''} ${res.error || ''}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'run') {
        const unknownFlags = Object.keys(flags).filter((k) => !VERIFY_RUN_FLAGS.has(k));
        if (unknownFlags.length > 0) {
          const hint = unknownFlags.includes('command')
            ? 'Use --driver "<cmd>" instead of --command.'
            : `Allowed flags: ${[...VERIFY_RUN_FLAGS].map((k) => `--${k}`).join(', ')}`;
          const error = `Unknown flag(s) for verify run: ${unknownFlags.map((k) => `--${k}`).join(', ')}. ${hint}`;
          emit(
            {
              ok: false,
              verdict: 'BLOCKED',
              exitCode: 2,
              code: 'E06_UNKNOWN_FLAG',
              unknown_flags: unknownFlags,
              error,
              hint,
            },
            jsonMode,
            [`Error [E06_UNKNOWN_FLAG]: ${error}`],
          );
          return 2;
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify run');
        const driverPath = requireNonEmptyFlag(flags, 'driver', jsonMode, 'verify run');
        const runtime = requireNonEmptyFlag(flags, 'runtime', jsonMode, 'verify run');
        const doctorPath = requireNonEmptyFlag(flags, 'doctor', jsonMode, 'verify run');
        const cleanupPath = requireNonEmptyFlag(flags, 'cleanup', jsonMode, 'verify run');
        const negativeControlPath = requireNonEmptyFlag(flags, 'negative-control', jsonMode, 'verify run');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'verify run');
        const featureMapArg = requireNonEmptyFlag(flags, 'feature-map', jsonMode, 'verify run');
        const rawOutPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'verify run');
        const outPath = rawOutPath && repoDir && !path.isAbsolute(rawOutPath)
          ? path.resolve(repoDir, rawOutPath)
          : rawOutPath;
        const actor = requireNonEmptyFlag(flags, 'actor', jsonMode, 'verify run') || 'verifier-runner';
        const scenario = requireNonEmptyFlag(flags, 'scenario', jsonMode, 'verify run');
        const surface = requireNonEmptyFlag(flags, 'surface', jsonMode, 'verify run');
        const runId = requireNonEmptyFlag(flags, 'run', jsonMode, 'verify run');

        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;
        const featureMap = featureMapArg ? readJsonFile(featureMapArg, repoDir) : null;

        if (surface) {
          if (!contract || driverPath || featureMap || outPath) {
            emit({ ok: false, error: 'verify run --surface requires --contract and excludes --driver, --feature-map and --out' }, jsonMode, [
              'Error: --surface reads drivers from contract.verification.surfaces[]',
            ]);
            return 2;
          }
          const sres = runSurfaces({ contract, surface, repoDir, runId, runtime, doctorPath, cleanupPath, negativeControlPath, actor, scenario, dryRun });
          emit(sres, jsonMode, [
            `verify run: verdict=${sres.verdict}${sres.run_id ? ` run=${sres.run_id}` : ''}`,
            ...(sres.surfaces || []).map((s) => `  ${s.surface_id}: ${s.verdict}${s.receipt_path ? ` receipt=${s.receipt_path}` : ''}`),
            ...(sres.error ? [`  ERROR: ${sres.error}`] : []),
          ]);
          return sres.exitCode;
        }

        let driverOpts = {};
        if (!featureMap && !featureMapArg) {
          const rawDriver = driverPath
            || (typeof contract?.verification?.driver === 'string' && contract.verification.driver.trim()
              ? contract.verification.driver.trim()
              : null);
          if (rawDriver) {
            const baseDir = repoDir || process.cwd();
            const candidate = path.resolve(baseDir, rawDriver);
            const isExistingFile = fs.existsSync(candidate) && fs.statSync(candidate).isFile();
            driverOpts = isExistingFile ? { driverPath: rawDriver } : resolveContractDriverOptions(rawDriver);
            if (driverOpts.error) {
              emit(
                {
                  ok: false,
                  verdict: 'BLOCKED',
                  exitCode: 2,
                  code: 'E06_UNRESOLVED_DRIVER',
                  error: driverOpts.error,
                },
                jsonMode,
                ['verify run: verdict=BLOCKED', `  ERROR: ${driverOpts.error}`],
              );
              return 2;
            }
          }
        }

        const res = runVerifier({
          ...driverOpts,
          ...(driverOpts.driverPath === undefined && driverOpts.verifySpec === undefined ? { driverPath } : {}),
          runtime: runtime || driverOpts.runtime || null,
          doctorPath,
          cleanupPath,
          negativeControlPath,
          contract,
          contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
          featureMap,
          featureMapPath: featureMapArg,
          repoDir,
          outPath,
          actor,
          scenario,
          dryRun,
        });
        emit(res, jsonMode, [
          `verify run: verdict=${res.verdict}${res.runtime ? ` runtime=${res.runtime}` : ''}${res.dry_run ? ' dry_run=true' : ''}${res.negative_control ? ` negative_control_caught=${res.negative_control_caught}` : ''}${res.log_path ? ` log=${res.log_path}` : ''}${res.receipt_path ? ` receipt=${res.receipt_path}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'fault-probe') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify fault-probe');
        const driverPath = requireNonEmptyFlag(flags, 'driver', jsonMode, 'verify fault-probe');
        const runtime = requireNonEmptyFlag(flags, 'runtime', jsonMode, 'verify fault-probe');
        const mode = requireNonEmptyFlag(flags, 'mode', jsonMode, 'verify fault-probe') || 'auto';
        const route = requireNonEmptyFlag(flags, 'route', jsonMode, 'verify fault-probe');
        const base = requireNonEmptyFlag(flags, 'base', jsonMode, 'verify fault-probe') || 'HEAD~1';
        const negativeControlPath = requireNonEmptyFlag(flags, 'negative-control', jsonMode, 'verify fault-probe');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'verify fault-probe');
        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;

        const res = runFaultProbe({
          repoDir,
          driverPath,
          runtime,
          mode,
          route,
          base,
          negativeControlPath,
          unauthorizedProbe: Boolean(flags['unauthorized-probe']),
          contract,
        });
        emit(res, jsonMode, [
          `verify fault-probe: verdict=${res.verdict} mode=${res.mode || mode}${res.code ? ` code=${res.code}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'check-drift') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify check-drift');
        const featureMapArg = requireNonEmptyFlag(flags, 'feature-map', jsonMode, 'verify check-drift');
        if (!featureMapArg) {
          const hint = 'node bin/sp.mjs verify check-drift --feature-map .stackpowers/feature-map.json --repo . --json';
          emit({ ok: false, error: 'verify check-drift requires --feature-map <path>', hint }, jsonMode, [
            'Error: --feature-map <path> is required',
            `Hint: ${hint}`,
          ]);
          return 2;
        }
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'verify check-drift');
        const sinceSha = requireNonEmptyFlag(flags, 'since', jsonMode, 'verify check-drift');
        const featureMap = readJsonFile(featureMapArg, repoDir);
        const receipt = receiptArg ? readJsonFile(receiptArg, repoDir) : null;

        const res = checkVerifierDrift({ featureMap, receipt, sinceSha, repoDir });
        emit(res, jsonMode, [
          `verify check-drift: status=${res.status || res.verdict} reusable=${res.receipt_reusable ?? false} impacted=${res.impacted_features?.length ?? 0}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'statechart-check') {
        const modelPath = requireNonEmptyFlag(flags, 'model', jsonMode, 'verify statechart-check');
        if (!modelPath) {
          const hint = 'node bin/sp.mjs verify statechart-check --model verify/model.json --json';
          emit({ ok: false, error: 'verify statechart-check requires --model <path>', hint }, jsonMode, [
            'Error: --model <path> is required',
            `Hint: ${hint}`,
          ]);
          return 2;
        }
        const mermaidPath = requireNonEmptyFlag(flags, 'mermaid', jsonMode, 'verify statechart-check');
        const emitMermaidPath = requireNonEmptyFlag(flags, 'emit-mermaid', jsonMode, 'verify statechart-check');
        const replayDriverPath = requireNonEmptyFlag(flags, 'replay-driver', jsonMode, 'verify statechart-check');
        const bridge = requireNonEmptyFlag(flags, 'bridge', jsonMode, 'verify statechart-check') || 'off';
        const maxStates = parseIntFlag(flags, 'max-states', jsonMode, 'verify statechart-check', { min: 1 });
        const tlaCfgPath = requireNonEmptyFlag(flags, 'tla-cfg', jsonMode, 'verify statechart-check');
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify statechart-check');
        const res = checkStatechartPreservation({
          modelPath,
          mermaidPath,
          emitMermaidPath,
          replayDriverPath,
          requireReplay: Boolean(flags['require-replay']),
          bridge,
          maxStates,
          tlaCfgPath,
          repoDir,
          dryRun,
        });
        emit(res, jsonMode, [
          `verify statechart-check: verdict=${res.verdict} exit=${res.exitCode}${res.format ? ` format=${res.format}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.violations || []).map((v) => `  VIOLATION [${v.code}] ${v.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'bisect-polluter') {
        const unknownFlags = Object.keys(flags).filter((k) => !VERIFY_BISECT_FLAGS.has(k));
        if (unknownFlags.length > 0) {
          const hint = `Allowed flags: ${[...VERIFY_BISECT_FLAGS].map((k) => `--${k}`).join(', ')}`;
          const error = `Unknown flag(s) for verify bisect-polluter: ${unknownFlags.map((k) => `--${k}`).join(', ')}. ${hint}`;
          emit(
            {
              ok: false,
              verdict: 'BLOCKED',
              exitCode: 2,
              code: 'E06_UNKNOWN_FLAG',
              unknown_flags: unknownFlags,
              error,
              hint,
            },
            jsonMode,
            [`Error [E06_UNKNOWN_FLAG]: ${error}`],
          );
          return 2;
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify bisect-polluter') || process.cwd();
        const target = requireNonEmptyFlag(flags, 'target', jsonMode, 'verify bisect-polluter');
        if (!target) {
          const hint = 'node bin/sp.mjs verify bisect-polluter --target tests/failing.test.mjs --dir tests --json';
          emit({ ok: false, verdict: 'BLOCKED', exitCode: 2, error: 'verify bisect-polluter requires --target <testFile>', hint }, jsonMode, [
            'Error: --target <testFile> is required',
            `Hint: ${hint}`,
          ]);
          return 2;
        }
        const candidates = requireNonEmptyFlag(flags, 'candidates', jsonMode, 'verify bisect-polluter');
        const dir = requireNonEmptyFlag(flags, 'dir', jsonMode, 'verify bisect-polluter');
        const cmdTemplate = requireNonEmptyFlag(flags, 'cmd', jsonMode, 'verify bisect-polluter') || undefined;
        const resetCmd = requireNonEmptyFlag(flags, 'reset-cmd', jsonMode, 'verify bisect-polluter') || null;
        const timeoutMs = parseIntFlag(flags, 'timeout-ms', jsonMode, 'verify bisect-polluter', { min: 100 });
        const res = bisectPolluter({
          target,
          candidates: candidates ?? undefined,
          dir: dir ?? undefined,
          cmd: cmdTemplate,
          resetCmd,
          repoDir,
          ...(timeoutMs !== null ? { timeoutMs } : {}),
          dryRun,
        });
        emit(res, jsonMode, [
          `verify bisect-polluter: verdict=${res.verdict}${res.polluter ? ` polluter=${res.polluter}` : ''}${res.runs_executed !== undefined ? ` runs=${res.runs_executed}` : ''}${res.dry_run ? ` planned_max_runs=${res.planned_max_runs} (dry-run)` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown verify subcommand: ${sub}` }, jsonMode, [`Unknown verify subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'checkpoint') {
      if (flags.help) return emitCommandHelp('checkpoint', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'checkpoint',
          message: 'Bare "sp checkpoint" requires a subcommand; use save|load|reconcile.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const explicitRepoDir = resolveOptionalRepoDir(flags, jsonMode, `checkpoint ${sub}`);
      const fileArg = requireNonEmptyFlag(flags, 'file', jsonMode, `checkpoint ${sub}`);
      const repoDir = inferGitRepoFromStateFile(explicitRepoDir, fileArg, flags.file !== undefined);

      if (sub === 'save') {
        const inArg = requireNonEmptyFlag(flags, 'in', jsonMode, 'checkpoint save');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'checkpoint save');
        const mdArg = requireNonEmptyFlag(flags, 'md', jsonMode, 'checkpoint save');
        const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'checkpoint save');
        const branch = requireNonEmptyFlag(flags, 'branch', jsonMode, 'checkpoint save');
        const stage = requireNonEmptyFlag(flags, 'stage', jsonMode, 'checkpoint save');
        const nextStep = requireNonEmptyFlag(flags, 'next-step', jsonMode, 'checkpoint save');
        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else if (!inArg) {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const res = saveCheckpoint({
          filePath: fileArg,
          inputPath: inArg,
          contract,
          repoDir,
          mdOutPath: mdArg,
          owner,
          branch,
          stage,
          nextStep,
          dryRun,
        });
        emit(res, jsonMode, [
          `checkpoint save: ok=${res.ok} valid=${res.valid} file=${res.file}${res.md_file ? ` md=${res.md_file}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'load') {
        const res = loadCheckpoint({ filePath: fileArg, repoDir: explicitRepoDir });
        emit(res, jsonMode, [
          `checkpoint load: valid=${res.valid} file=${res.file}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'reconcile') {
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'checkpoint reconcile');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'checkpoint reconcile');
        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }
        const res = reconcileCheckpoint({
          filePath: fileArg,
          repoDir,
          contract,
          baseDir: baseDirArg,
          strict: Boolean(flags.strict),
        });
        emit(res, jsonMode, [
          `checkpoint reconcile: valid=${res.valid} reconciled=${res.reconciled} head=${res.git_head || 'none'} dirty=${res.git_dirty} drift=${res.drift.length} warnings=${res.warnings.length}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
          ...(res.drift || []).map((d) => `  DRIFT [${d.code}] ${d.message}`),
          ...(res.warnings || []).map((w) => `  WARN  [${w.code}] ${w.message}`),
        ]);
        return res.exitCode;
      }

      emit(
        { ok: false, error: `Unknown checkpoint subcommand: ${sub}` },
        jsonMode,
        [`Unknown checkpoint subcommand: ${sub}`],
      );
      return 2;
    }

  return undefined;
}
