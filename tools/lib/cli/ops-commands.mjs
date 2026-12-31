import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runGardenAudit } from '../garden.mjs';
import { vetPerfBenchmark } from '../perf-vet.mjs';
import { generateKetchupBrief } from '../ketchup.mjs';
import { buildPrPacket, evaluateCiGate } from '../pr-packet.mjs';
import { summarizeTrace } from '../trace/ledger.mjs';
import { diagnoseTrace, formatDiagnoseLines } from '../trace/diagnose.mjs';
import { babysitPR, checkIntegration } from '../integration/merge-eligibility.mjs';
import { postMergeAudit } from '../integration/audit.mjs';
import { shipStack } from '../integration/ship-stack.mjs';
import {
  DEFAULT_ROOT, emit, emitCommandHelp, requireNonEmptyFlag,
  resolveGraphArgAndLoad, resolveOptionalRepoDir, resolveRepoRelativePath,
} from './helpers.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';

export async function handleOpsCommand({ cmd, sub, flags, jsonMode, dryRun }) {
    if (cmd === 'integration') {
      if (flags.help) return emitCommandHelp('integration', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'integration',
          message: 'Bare "sp integration" requires a subcommand; use check|babysit|ship-stack|audit.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `integration ${sub}`);

      if (sub === 'check' || sub === 'babysit') {
        const pr = requireNonEmptyFlag(flags, 'pr', jsonMode, `integration ${sub}`);
        const ghBin = requireNonEmptyFlag(flags, 'gh-bin', jsonMode, `integration ${sub}`);
        const rebaseCountArg = requireNonEmptyFlag(flags, 'rebase-count', jsonMode, `integration ${sub}`);
        const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, `integration ${sub}`);
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, `integration ${sub}`) || 'main';
        const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, `integration ${sub}`);
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, `integration ${sub}`);
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, `integration ${sub}`);
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, `integration ${sub}`);
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, `integration ${sub}`);
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, `integration ${sub}`);
        const verifierPath = requireNonEmptyFlag(flags, 'verifier-path', jsonMode, `integration ${sub}`);
        const verifierRevision = requireNonEmptyFlag(flags, 'verifier-rev', jsonMode, `integration ${sub}`);

        const opts = {
          repoDir,
          pr,
          ghBin,
          smartRebase: Boolean(flags['smart-rebase']),
          rebaseCount: rebaseCountArg ? Number(rebaseCountArg) : 0,
          prHead,
          trunk,
          endpoint,
          authority,
          ciPath: ciArg,
          contractPath: contractArg,
          receiptPath: receiptArg,
          baseDir: baseDirArg,
          verifierPath,
          verifierRevision,
        };
        const res = sub === 'babysit' ? babysitPR(opts) : checkIntegration(opts);
        emit(res, jsonMode, [
          `integration ${sub}: status=${res.status} ready=${res.ready} endpoint=${res.requested_endpoint || 'n/a'} allowed=${res.allowed_endpoint || 'n/a'} head_fresh=${res.head_fresh} trunk_drift=${res.trunk_drift} ci=${res.ci_status}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
          ...(res.warnings || []).map((w) => `  WARN: ${w}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ship-stack') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'integration ship-stack');
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'integration ship-stack');
        const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, 'integration ship-stack') || 'merge-ready';
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, 'integration ship-stack');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'integration ship-stack');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'integration ship-stack');
        const res = shipStack({
          graph,
          repoDir,
          trunk,
          endpoint,
          authority,
          ciPath: ciArg,
          baseDir: baseDirArg,
        });
        if (dryRun) res.dry_run = true;
        emit(res, jsonMode, [
          `integration ship-stack: ready=${res.ready} order=[${(res.order || []).join(', ')}] ` +
            `candidates=[${(res.merge_order || []).map((n) => n.id).join(', ')}] pending=[${(res.pending || []).join(', ')}]` +
            (res.blocked_at ? ` blocked_at=${res.blocked_at}` : ''),
          ...(res.results || []).flatMap((r) => (r.blockers || []).map((b) => `  BLOCKER [${r.id}]: ${b}`)),
        ]);
        return res.exitCode;
      }

      if (sub === 'audit') {
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'integration audit') || 'main';
        const mergeSha = requireNonEmptyFlag(flags, 'merge-sha', jsonMode, 'integration audit');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'integration audit');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'integration audit');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'integration audit');
        const res = postMergeAudit({
          repoDir,
          trunk,
          mergeSha,
          contractPath: contractArg,
          receiptPath: receiptArg,
          baseDir: baseDirArg,
        });
        emit(res, jsonMode, [
          `integration audit: ok=${res.ok} merged_into_trunk=${res.merged_into_trunk} trunk=${res.trunk}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown integration subcommand: ${sub}` }, jsonMode, [`Unknown integration subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'eval') {
      if (flags.help) return emitCommandHelp('eval', jsonMode);
      if (!sub) {
        const msg = 'Bare "sp eval" requires a subcommand; use run|list|baseline|ablate-prose.';
        emit({ ok: false, error: msg, command: 'eval' }, jsonMode, [msg]);
        return 2;
      }

      if (sub === 'ablate-prose') {
        let runProseAblation;
        try {
          ({ runProseAblation } = await import('../prose-ablation.mjs'));
        } catch (err) {
          if (err?.code === 'ERR_MODULE_NOT_FOUND') {
            const msg = 'dev-only command not bundled in npm package';
            emit({ ok: false, verdict: 'BLOCKED', status: 'BLOCKED', exitCode: 2, command: 'eval', subcommand: sub, error: msg }, jsonMode, [`Error: ${msg}`]);
            return 2;
          }
          throw err;
        }
        const rootArg = requireNonEmptyFlag(flags, 'root', jsonMode, 'eval ablate-prose');
        const rootDir = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval ablate-prose') : null;
        const strict = Boolean(flags.strict);
        const res = runProseAblation({ rootDir, outPath, dryRun, strict });
        emit(res, jsonMode, [
          res.error
            ? `Error: ${res.error}`
            : `eval ablate-prose: verdict=${res.verdict} armA=${res.arms.arm_a_full.estimated_tokens}tok armB=${res.arms.arm_b_router_plus_t0.estimated_tokens}tok (-${res.arms.arm_b_router_plus_t0.token_reduction_vs_full_pct}%) armC=${res.arms.arm_c_minimal_rule.estimated_tokens}tok (-${res.arms.arm_c_minimal_rule.token_reduction_vs_full_pct}%) candidates=${res.ablation_candidates_count}`,
        ]);
        return res.exitCode;
      }

      let listEvals;
      let runEvals;
      if (sub === 'list' || sub === 'run') {
        try {
          ({ listEvals, runEvals } = await import('../eval-runner.mjs'));
        } catch (err) {
          if (err?.code === 'ERR_MODULE_NOT_FOUND') {
            const msg = 'dev-only command not bundled in npm package';
            emit({ ok: false, verdict: 'BLOCKED', status: 'BLOCKED', exitCode: 2, command: 'eval', subcommand: sub, error: msg }, jsonMode, [`Error: ${msg}`]);
            return 2;
          }
          throw err;
        }
      }
      const rootArg = requireNonEmptyFlag(flags, 'root', jsonMode, `eval ${sub}`);
      const rootDir = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
      const tier = flags.tier !== undefined ? requireNonEmptyFlag(flags, 'tier', jsonMode, `eval ${sub}`) : 'all';
      const filter = flags.filter !== undefined ? requireNonEmptyFlag(flags, 'filter', jsonMode, `eval ${sub}`) : null;

      if (sub === 'list' || sub === 'run') {
        const scenariosPath = path.join(rootDir, 'evals', 'scenarios.json');
        if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory() && !fs.existsSync(scenariosPath)) {
          const msg = `Eval scenarios unavailable in "${rootDir}": missing evals/scenarios.json (lean single-host bundle excludes evals/).`;
          emit(
            { ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: sub, root: rootDir, error: msg },
            jsonMode,
            [`Error [BLOCKED]: ${msg}`],
          );
          return 2;
        }
      }

      if (sub === 'list') {
        const res = listEvals({ rootDir, tier, filter });
        if (!res.ok) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return res.exitCode;
        }
        emit(res, jsonMode, [
          `eval list (tier=${res.tier}): ${res.total} scenario(s)`,
          ...res.scenarios.map((s) => `  ${s.id} [${s.tiers.join(',')}] ${s.title}`),
        ]);
        return 0;
      }

      if (sub === 'run') {
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval run') : null;
        const res = await runEvals({ rootDir, tier, filter, outPath: dryRun ? null : outPath });
        if (dryRun && outPath) {
          res.dry_run = true;
          res.would_write = path.resolve(outPath);
        }
        if (!res.ok && res.exitCode === 2) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return 2;
        }
        emit(res, jsonMode, [
          `eval run (${res.tier}): ${res.ok ? 'PASS' : 'FAIL'} (total=${res.total}, passed=${res.passed}, failed=${res.failed}, skipped=${res.skipped})`,
          ...(res.out_path ? [`  saved=${res.out_path}`] : []),
          ...res.results
            .filter((r) => r.verdict !== 'PASS')
            .map((r) => `  FAIL ${r.eval_id}: ${r.failures.join('; ')}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'baseline') {
        const inPath = flags.in !== undefined ? requireNonEmptyFlag(flags, 'in', jsonMode, 'eval baseline') : null;
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval baseline') : null;
        const targetBaselinePath = path.join(rootDir, 'evals', 'baseline-comparison.mjs');
        const defaultBaselinePath = path.join(DEFAULT_ROOT, 'evals', 'baseline-comparison.mjs');
        const modulePath = fs.existsSync(targetBaselinePath)
          ? targetBaselinePath
          : rootArg
            ? null
            : fs.existsSync(defaultBaselinePath)
              ? defaultBaselinePath
              : null;
        if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
          const msg = `Root directory does not exist: ${rootArg || rootDir}`;
          emit({ ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: 'baseline', root: rootDir, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        if (!modulePath) {
          const msg = `Eval baseline unavailable in "${rootDir}": missing evals/baseline-comparison.mjs (lean single-host bundle excludes evals/).`;
          emit(
            { ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: 'baseline', root: rootDir, error: msg },
            jsonMode,
            [`Error [BLOCKED]: ${msg}`],
          );
          return 2;
        }
        const { runBaselineComparison } = await import(pathToFileURL(modulePath).href);
        const res = runBaselineComparison({ rootDir, inPath, outPath: dryRun ? null : outPath });
        if (dryRun && outPath) {
          res.dry_run = true;
          res.would_write = path.resolve(outPath);
        }
        if (!res.ok && res.exitCode === 2) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return 2;
        }
        emit(res, jsonMode, [
          `eval baseline: ${res.ok ? 'PASS' : 'FAIL'}`,
          ...Object.entries(res.variants || {}).map(([name, v]) =>
            v.executed === false
              ? `  ${name}: not-executed (accepted=${v.accepted_count}, reg_escape=${v.regression_escape}, cost=${v.metrics?.cost_usd})`
              : `  ${name}: accepted=${v.accepted_count}/${v.total_checks} (${v.accepted_rate}) reg_escape=${v.regression_escape} cost=${v.metrics?.cost_usd}`,
          ),
          ...(res.out_path ? [`  saved=${res.out_path}`] : []),
        ]);
        return res.exitCode ?? 0;
      }

      emit({ ok: false, error: `Unknown eval subcommand: ${sub}` }, jsonMode, [`Unknown eval subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'garden') {
      if (flags.help) return emitCommandHelp('garden', jsonMode);
      if (!sub || sub !== 'audit') {
        const hint = 'node bin/sp.mjs garden audit --repo . --json';
        emit(
          { ok: false, error: `garden requires subcommand "audit" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          [`Error: garden requires subcommand "audit"`, `Hint: ${hint}`],
        );
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'garden audit');
      const sinceRef = requireNonEmptyFlag(flags, 'since', jsonMode, 'garden audit');
      if (sinceRef !== null && !sinceRef.startsWith('-') && spawnSync('git', ['rev-parse', '--verify', '--quiet', `${sinceRef}^{commit}`], {
        cwd: repoDir || process.cwd(), stdio: 'ignore',
      }).status !== 0) {
        const error = `garden audit --since ref does not resolve to a commit: ${sinceRef}`;
        emit({ ok: false, verdict: 'BLOCKED', exitCode: 2, error }, jsonMode, [`Error: ${error}`]);
        return 2;
      }
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'garden audit');
      const res = runGardenAudit({
        repoDir,
        diffOnly: Boolean(flags['diff-only']),
        sinceRef,
        outPath,
        saveQueue: Boolean(flags.save),
        dryRun,
      });
      emit(res, jsonMode, [
        `garden audit (${res.mode || 'repo'}): contagion=${res.summary?.contagion_total ?? 0} fault_clusters=${res.summary?.fault_cluster_count ?? 0} rule_gaps=${res.summary?.rule_enforcer_gap_count ?? 0}${res.queue_file ? ` queue=${res.queue_file}` : ''}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'perf') {
      if (flags.help) return emitCommandHelp('perf', jsonMode);
      if (!sub || sub !== 'vet') {
        const hint = 'node bin/sp.mjs perf vet --report .stackpowers/perf-report.json --json';
        emit(
          { ok: false, error: `perf requires subcommand "vet" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: perf requires subcommand "vet"', `Hint: ${hint}`],
        );
        return 2;
      }
      const reportPath = requireNonEmptyFlag(flags, 'report', jsonMode, 'perf vet');
      if (!reportPath) {
        const hint = 'node bin/sp.mjs perf vet --report .stackpowers/perf-report.json --json';
        emit({ ok: false, error: 'perf vet requires --report <path>', hint }, jsonMode, [
          'Error: --report <path> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const res = vetPerfBenchmark({ reportPath });
      emit(res, jsonMode, [
        `perf vet: verdict=${res.verdict} exit=${res.exitCode}${res.stats ? ` medianA=${res.stats.median_a} medianB=${res.stats.median_b} speedup=${res.stats.speedup_ratio}x` : ''}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ...(res.reason ? [`  REASON: ${res.reason}`] : []),
        ...(res.violations || []).map((v) => `  VIOLATION [${v.code}] (${v.gate}) ${v.message}`),
      ]);
      return res.exitCode;
    }

    if (cmd === 'ketchup') {
      if (flags.help) return emitCommandHelp('ketchup', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'ketchup');
      const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'ketchup');
      const checkpointPath = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'ketchup');
      const receiptPath = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'ketchup');
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'ketchup');
      const res = generateKetchupBrief({
        repoDir,
        contractPath,
        checkpointPath,
        receiptPath,
        outPath,
        dryRun,
      });
      emit(res, jsonMode, [
        res.ok ? res.brief : `Error: ${res.error}`,
      ]);
      return res.exitCode;
    }


    if (cmd === 'pr-packet') {
      if (flags.help) return emitCommandHelp('pr-packet', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'pr-packet');
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'pr-packet');
      const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'pr-packet');
      const receiptsArg = requireNonEmptyFlag(flags, 'receipts', jsonMode, 'pr-packet');
      const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, 'pr-packet');
      const diffBase = requireNonEmptyFlag(flags, 'diff-base', jsonMode, 'pr-packet');
      const baseDir = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'pr-packet');
      const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'pr-packet');
      if (!contractArg || (!receiptArg && !receiptsArg)) {
        emit({ ok: false, error: 'pr-packet requires --contract <path> and --receipt or --receipts' }, jsonMode, [
          'Error: pr-packet requires --contract <path> and --receipt or --receipts',
        ]);
        return 2;
      }
      const res = buildPrPacket({
        contractPath: resolveRepoRelativePath(contractArg, repoDir),
        receiptPath: receiptArg ? resolveRepoRelativePath(receiptArg, repoDir) : null,
        receiptsPath: receiptsArg ? resolveRepoRelativePath(receiptsArg, repoDir) : null,
        repoDir: repoDir || process.cwd(),
        prHead: prHead || null,
        diffBase: diffBase || null,
        baseDir: baseDir ? path.resolve(baseDir) : null,
      });
      if (outArg && !dryRun) {
        const absOut = path.resolve(outArg);
        const outGuard = guardCliWritePath(absOut, {
          repoDir: repoDir || process.cwd(),
          contractPath: resolveRepoRelativePath(contractArg, repoDir),
          toolName: 'sp pr-packet',
        });
        if (!outGuard.ok) {
          emit(outGuard, jsonMode, [`Error: ${outGuard.error}`]);
          return outGuard.exitCode;
        }
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, res.markdown, 'utf8');
        res.out_path = absOut;
      }
      emit(res, jsonMode, [res.markdown.trimEnd()]);
      return res.exitCode;
    }

    if (cmd === 'ci-gate') {
      if (flags.help) return emitCommandHelp('ci-gate', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'ci-gate');
      const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, 'ci-gate');
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'ci-gate');
      const receiptsArg = requireNonEmptyFlag(flags, 'receipts', jsonMode, 'ci-gate');
      const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'ci-gate');
      const diffBase = requireNonEmptyFlag(flags, 'diff-base', jsonMode, 'ci-gate');
      const baseDir = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'ci-gate');
      const res = evaluateCiGate({
        prHead,
        contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
        receiptsPath: (receiptsArg || receiptArg) ? resolveRepoRelativePath(receiptsArg || receiptArg, repoDir) : null,
        repoDir: repoDir || process.cwd(),
        diffBase: diffBase || null,
        baseDir: baseDir ? path.resolve(baseDir) : null,
      });
      emit(res, jsonMode, [
        res.markdown ? res.markdown.trimEnd() : `ci-gate: ${res.verdict} ${JSON.stringify(res.violations)}`,
      ]);
      return res.exitCode;
    }

    if (cmd === 'trace') {
      if (flags.help) return emitCommandHelp('trace', jsonMode);
      if (sub === 'summary') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'trace summary') || process.cwd();
        const runId = requireNonEmptyFlag(flags, 'run', jsonMode, 'trace summary') || null;
        const res = summarizeTrace(repoDir, { runId });
        emit(res, jsonMode, [
          `trace summary: events=${res.event_count} premise_locks=${res.premise_locks} verifier_runs=${res.verifier.runs} avg_ms=${res.verifier.avg_duration_ms} cost_usd=${res.total_cost_usd}`,
        ]);
        return res.exitCode;
      }
      if (sub === 'diagnose') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'trace diagnose') || process.cwd();
        const runId = requireNonEmptyFlag(flags, 'run', jsonMode, 'trace diagnose');
        const transcriptPath = requireNonEmptyFlag(flags, 'transcript', jsonMode, 'trace diagnose');
        const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'trace diagnose');
        const res = diagnoseTrace({ repoDir, runId, transcriptPath, outPath, dryRun });
        emit(res, jsonMode, formatDiagnoseLines(res));
        return res.exitCode;
      }
      emit({ ok: false, error: 'trace requires subcommand "summary" or "diagnose"' }, jsonMode, [
        'Error: trace requires subcommand "summary" or "diagnose"',
      ]);
      return 2;
    }
  return undefined;
}
