import fs from 'node:fs';
import path from 'node:path';
import { loadCheckpoint } from '../checkpoint.mjs';
import { compileBrief, packContextAnchor, recallContext, recallGitHistory } from '../context-compiler.mjs';
import { generateBudgetReport, routeBudget } from '../budget.mjs';
import {
  computeReadyQueue, detectWaitVsStall, getGraphStatus, holdGraph,
  invalidateDownstream, listTasks, reconcileGraph, transitionTask, validateTaskGraph,
} from '../task-graph.mjs';
import {
  emit, emitCommandHelp, inferGitRepoFromStateFile, parseBooleanFlag, readJsonFile,
  requireNonEmptyFlag, resolveGraphArgAndLoad, resolveOptionalRepoDir, resolveRepoRelativePath,
} from './helpers.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';

export async function handleContextCommand({ cmd, sub, flags, jsonMode, dryRun }) {
    if (cmd === 'context') {
      if (flags.help) return emitCommandHelp('context', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'context',
          message: 'Bare "sp context" requires a subcommand; use compile|recall|pack.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `context ${sub}`);

      if (sub === 'pack') {
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context pack');
        const checkpointArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context pack');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'context pack');
        const historyArg = requireNonEmptyFlag(flags, 'history', jsonMode, 'context pack');
        const maxTokens = flags['max-tokens'] !== undefined ? Number(flags['max-tokens']) : 500;
        const res = packContextAnchor({
          repoDir: repoDir || process.cwd(),
          contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
          checkpointPath: checkpointArg ? resolveRepoRelativePath(checkpointArg, repoDir) : null,
          receiptPath: receiptArg ? resolveRepoRelativePath(receiptArg, repoDir) : null,
          historyPath: historyArg ? resolveRepoRelativePath(historyArg, repoDir) : null,
          maxTokens,
        });
        emit(res, jsonMode, [res.ok ? res.anchor : `Error: ${res.error}`]);
        return res.exitCode;
      }

      if (sub === 'compile') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'context compile');
        if (!taskId) {
          emit({ ok: false, error: 'context compile requires --task <id>' }, jsonMode, [
            'Error: --task <id> is required',
          ]);
          return 2;
        }
        const cpArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context compile');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context compile');
        const graphArg = requireNonEmptyFlag(flags, 'graph', jsonMode, 'context compile');
        const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'context compile');
        const maxBytesArg = requireNonEmptyFlag(flags, 'max-bytes', jsonMode, 'context compile');
        const maxTokensArg = requireNonEmptyFlag(flags, 'max-tokens', jsonMode, 'context compile');

        let checkpoint = null;
        if (cpArg) {
          const loaded = loadCheckpoint({ filePath: cpArg, repoDir });
          if (loaded.exitCode !== 0) {
            emit(
              { ok: false, error: loaded.error || 'Checkpoint failed validation', file: loaded.file, errors: loaded.errors },
              jsonMode,
              [`Error: ${loaded.error || 'Checkpoint failed validation'}`],
            );
            return loaded.exitCode;
          }
          checkpoint = loaded.checkpoint;
        } else {
          const defaultCpPath = path.join(repoDir || process.cwd(), '.stackpowers', 'checkpoint.json');
          if (fs.existsSync(defaultCpPath)) {
            const loaded = loadCheckpoint({ filePath: defaultCpPath, repoDir });
            if (loaded.valid) checkpoint = loaded.checkpoint;
          }
        }

        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const taskGraph = graphArg ? readJsonFile(graphArg, repoDir) : null;
        const ledgerArg = requireNonEmptyFlag(flags, 'ledger', jsonMode, 'context compile');
        const resolvedLedger = ledgerArg
          ? path.isAbsolute(ledgerArg)
            ? ledgerArg
            : path.resolve(repoDir || process.cwd(), ledgerArg)
          : null;
        const res = compileBrief({
          taskId,
          checkpoint,
          contract,
          taskGraph,
          ledgerPath: resolvedLedger,
          maxBytes: maxBytesArg,
          maxTokens: maxTokensArg,
        });

        if (!res.ok) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return res.exitCode;
        }

        if (outArg) {
          const outAbs = path.resolve(outArg);
          if (dryRun) {
            res.dry_run = true;
            res.would_write = outAbs;
          } else {
            const outGuard = guardCliWritePath(outAbs, {
              repoDir,
              contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
              toolName: 'sp context compile',
            });
            if (!outGuard.ok) {
              emit(outGuard, jsonMode, [`Error: ${outGuard.error}`]);
              return outGuard.exitCode;
            }
            fs.mkdirSync(path.dirname(outAbs), { recursive: true });
            fs.writeFileSync(outAbs, `${res.brief}\n`, 'utf8');
            res.out_file = outAbs;
          }
        }

        emit(res, jsonMode, [
          `context compile: task=${res.task_id} bytes=${res.byte_count}/${res.max_bytes} truncated=${res.truncated}${res.out_file ? ` out=${res.out_file}` : ''}`,
          res.brief,
        ]);
        return res.exitCode;
      }

      if (sub === 'recall') {
        const query = requireNonEmptyFlag(flags, 'query', jsonMode, 'context recall');
        const maxBytesArg = requireNonEmptyFlag(flags, 'max-bytes', jsonMode, 'context recall');

        if (flags.git) {
          const symbol = requireNonEmptyFlag(flags, 'symbol', jsonMode, 'context recall --git');
          const filePath = requireNonEmptyFlag(flags, 'path', jsonMode, 'context recall --git');
          const maxCommitsArg = requireNonEmptyFlag(flags, 'max-commits', jsonMode, 'context recall --git');
          const res = recallGitHistory({
            repoDir,
            symbol,
            filePath,
            query,
            maxCommits: maxCommitsArg ? Number(maxCommitsArg) : 5,
            maxBytes: maxBytesArg ?? undefined,
          });
          emit(res, jsonMode, [
            res.ok
              ? `context recall --git: records=${res.record.length} inferences=${res.inference.length} unrecorded=${res.unrecorded.length} bytes=${res.byte_count}/${res.max_bytes}`
              : `Error: ${res.error}`,
            ...(res.ok ? [res.brief] : []),
          ]);
          return res.exitCode;
        }

        const cpArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context recall');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context recall');
        const section = requireNonEmptyFlag(flags, 'section', jsonMode, 'context recall') || 'all';

        let checkpoint = null;
        if (cpArg) {
          const loaded = loadCheckpoint({ filePath: cpArg, repoDir });
          if (loaded.exitCode !== 0) {
            emit(
              { ok: false, error: loaded.error || 'Checkpoint failed validation', file: loaded.file, errors: loaded.errors },
              jsonMode,
              [`Error: ${loaded.error || 'Checkpoint failed validation'}`],
            );
            return loaded.exitCode;
          }
          checkpoint = loaded.checkpoint;
        } else {
          const defaultCpPath = path.join(repoDir || process.cwd(), '.stackpowers', 'checkpoint.json');
          if (fs.existsSync(defaultCpPath)) {
            const loaded = loadCheckpoint({ filePath: defaultCpPath, repoDir });
            if (loaded.valid) checkpoint = loaded.checkpoint;
          }
        }

        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const res = recallContext({
          checkpoint,
          contract,
          query,
          section,
          maxBytes: maxBytesArg ?? undefined,
        });
        emit(res, jsonMode, [
          res.ok
            ? `context recall: section=${res.section} bytes=${res.byte_count}/${res.max_bytes} truncated=${res.truncated}`
            : `Error: ${res.error}`,
          ...(res.ok ? [res.brief] : []),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown context subcommand: ${sub}` }, jsonMode, [`Unknown context subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'budget') {
      if (flags.help) return emitCommandHelp('budget', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'budget',
          message: 'Bare "sp budget" requires a subcommand; use route|report.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `budget ${sub}`);

      if (sub === 'route') {
        const stepType = requireNonEmptyFlag(flags, 'step-type', jsonMode, 'budget route');
        if (!stepType) {
          emit({ ok: false, error: 'budget route requires --step-type <tool|semantic>' }, jsonMode, [
            'Error: --step-type <tool|semantic> is required',
          ]);
          return 2;
        }
        const risk = requireNonEmptyFlag(flags, 'risk', jsonMode, 'budget route') || 'med';
        const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'budget route');
        const metricsArg = requireNonEmptyFlag(flags, 'metrics', jsonMode, 'budget route');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'budget route');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'budget route');
        const headSha = requireNonEmptyFlag(flags, 'head', jsonMode, 'budget route');
        const verifierPath = requireNonEmptyFlag(flags, 'verifier-path', jsonMode, 'budget route');
        const verifierRevision = requireNonEmptyFlag(flags, 'verifier-rev', jsonMode, 'budget route');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'budget route');

        const metrics = metricsArg ? readJsonFile(metricsArg, repoDir) : null;
        const receipt = receiptArg ? readJsonFile(receiptArg, repoDir) : null;
        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;
        const baseDir = baseDirArg ? path.resolve(baseDirArg) : repoDir || process.cwd();
        const escalate = parseBooleanFlag(flags.escalate, false);
        if (escalate === null) {
          emit(
            { ok: false, error: `budget route --escalate invalid value "${flags.escalate}": expected true|false` },
            jsonMode,
            [`Error: --escalate invalid value "${flags.escalate}": expected true|false`],
          );
          return 2;
        }

        const res = routeBudget({
          stepType,
          risk,
          host,
          escalate,
          metrics,
          receipt,
          contract,
          repoDir,
          headSha,
          verifierPath,
          verifierRevision,
          baseDir,
        });
        emit(res, jsonMode, [
          res.ok
            ? `budget route: tier=${res.tier} executor=${res.executor} step_type=${res.step_type} risk=${res.risk} cost_per_accepted_pr=${res.cost_per_accepted_pr}`
            : `budget route: status=${res.status} ${res.reason || res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'report') {
        const metricsArg = requireNonEmptyFlag(flags, 'metrics', jsonMode, 'budget report');
        const ledgerArg = requireNonEmptyFlag(flags, 'ledger', jsonMode, 'budget report');
        const metrics = metricsArg ? readJsonFile(metricsArg, repoDir) : null;
        const resolvedLedger = ledgerArg
          ? path.isAbsolute(ledgerArg)
            ? ledgerArg
            : path.resolve(repoDir || process.cwd(), ledgerArg)
          : null;
        const res = generateBudgetReport({ metrics, ledgerPath: resolvedLedger });
        emit(res, jsonMode, [
          `budget report: cost_per_accepted_pr=${res.cost_per_accepted_pr} tokens_in=${res.metrics.tokens_in} tokens_out=${res.metrics.tokens_out} cost_usd=${res.metrics.cost_usd}${res.ledger ? ` invocations=${res.ledger.invocations_count} accepted=${res.ledger.accepted_tasks}` : ''}`,
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown budget subcommand: ${sub}` }, jsonMode, [`Unknown budget subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'task') {
      if (flags.help) return emitCommandHelp('task', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'task',
          message: 'Bare "sp task" requires a subcommand; use validate|ready|list|transition|check-stall.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `task ${sub}`);

      if (sub === 'validate') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task validate');
        const res = validateTaskGraph(graph, { repoDir });
        emit(res, jsonMode, [
          `task validate: valid=${res.valid} nodes=${res.node_count} cycle=${res.cycle_detected} conflicts=${res.ownership_conflicts.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ready') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task ready');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'task ready');
        const res = computeReadyQueue(graph, { repoDir, baseRef });
        emit(res, jsonMode, [
          `task ready: graph=${res.graph_id || 'unknown'} ready=[${res.ready.join(', ')}]`,
          ...(res.errors || []).map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'list') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task list');
        const res = listTasks(graph, { repoDir });
        emit(res, jsonMode, [
          `task list: graph=${res.graph_id || 'unknown'} total=${res.node_count} ready=[${res.ready.join(', ')}]`,
          ...res.tasks.map((t) => `  ${t.id}: state=${t.state} owner=${t.owner || 'none'} branch=${t.branch}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'transition') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task transition');
        const effectiveRepoDir = inferGitRepoFromStateFile(repoDir, graphPath, flags.graph !== undefined);
        const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'task transition');
        const to = requireNonEmptyFlag(flags, 'to', jsonMode, 'task transition');
        if (!id || !to) {
          const msg = 'task transition requires --id <task-id> and --to <state>';
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'task transition');
        const branch = requireNonEmptyFlag(flags, 'branch', jsonMode, 'task transition');
        const rawWorktree = flags.worktree !== undefined ? requireNonEmptyFlag(flags, 'worktree', jsonMode, 'task transition') : undefined;
        const worktree = rawWorktree === undefined ? undefined : rawWorktree === 'null' ? null : rawWorktree;
        const evidenceRef = requireNonEmptyFlag(flags, 'evidence', jsonMode, 'task transition');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'task transition');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'task transition');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'task transition');
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'task transition');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'task transition');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'task transition');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'task transition');
        const clearInvalidation = parseBooleanFlag(flags['clear-invalidation'], false);

        const res = transitionTask({
          graph,
          graphPath,
          id,
          to,
          owner,
          branch,
          worktree,
          evidenceRef,
          receiptPath: receiptArg,
          contractPath: contractArg,
          ciPath: ciArg,
          trunk,
          baseRef,
          repoDir: effectiveRepoDir,
          baseDir: baseDirArg,
          reason,
          clearInvalidation: Boolean(clearInvalidation),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `task transition: ${res.id} ${res.previous_state} -> ${res.state} (saved ${res.graph_file || 'in-memory'})`
            : `task transition BLOCKED/FAILED (${res.id || id} stays ${res.state || 'unknown'}): ${res.error}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'check-stall') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task check-stall');
        const staleMsArg = requireNonEmptyFlag(flags, 'stale-ms', jsonMode, 'task check-stall');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'task check-stall');
        const nowArg = requireNonEmptyFlag(flags, 'now', jsonMode, 'task check-stall');
        const ciData = ciArg ? readJsonFile(ciArg, repoDir) : null;
        const res = detectWaitVsStall(graph, {
          ciData,
          stallThresholdMs: staleMsArg !== null ? Number(staleMsArg) : 300000,
          now: nowArg,
          repoDir,
        });
        emit(res, jsonMode, [
          res.error
            ? `task check-stall error: ${res.error}`
            : `task check-stall: stalled=${res.stalled.length} waiting=${res.waiting.length} active=${res.active.length}`,
          ...res.stalled.map((s) => `  STALLED: ${s.id} (owner=${s.owner || 'none'}, age=${s.heartbeat_age_ms}ms)`),
          ...res.waiting.map((w) => `  WAITING: ${w.id} (${w.reason})`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown task subcommand: ${sub}` }, jsonMode, [`Unknown task subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'graph') {
      if (flags.help) return emitCommandHelp('graph', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'graph',
          message: 'Bare "sp graph" requires a subcommand; use validate|ready|status|invalidate|hold|reconcile.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `graph ${sub}`);

      if (sub === 'validate') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph validate');
        const res = validateTaskGraph(graph, { repoDir });
        emit(res, jsonMode, [
          `graph validate: valid=${res.valid} nodes=${res.node_count} cycle=${res.cycle_detected} conflicts=${res.ownership_conflicts.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ready') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph ready');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'graph ready');
        const res = computeReadyQueue(graph, { repoDir, baseRef });
        emit(res, jsonMode, [
          `graph ready: graph=${res.graph_id || 'unknown'} ready=[${res.ready.join(', ')}]`,
          ...(res.errors || []).map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'status') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph status');
        const staleMsArg = requireNonEmptyFlag(flags, 'stale-ms', jsonMode, 'graph status');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'graph status');
        const nowArg = requireNonEmptyFlag(flags, 'now', jsonMode, 'graph status');
        const ciData = ciArg ? readJsonFile(ciArg, repoDir) : null;
        const res = getGraphStatus(graph, {
          ciData,
          stallThresholdMs: staleMsArg !== null ? Number(staleMsArg) : 300000,
          now: nowArg,
          repoDir,
        });
        emit(res, jsonMode, [
          res.error
            ? `graph status error: ${res.error}`
            : `graph status: graph=${res.graph_id || 'unknown'} valid=${res.valid} nodes=${res.node_count} ready=[${res.ready.join(', ')}] stalled=${res.stalled.length} waiting=${res.waiting.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'invalidate') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph invalidate');
        const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'graph invalidate');
        if (!id) {
          const msg = 'graph invalidate requires --id <task-id>';
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'graph invalidate');
        const res = invalidateDownstream({ graph, graphPath, id, reason, dryRun });
        emit(res, jsonMode, [
          res.ok
            ? `graph invalidate: root=${res.target_id} invalidated=[${res.invalidated.join(', ')}] saved=${res.graph_file}`
            : `graph invalidate error: ${res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'hold') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph hold');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'graph hold');
        const actor = requireNonEmptyFlag(flags, 'actor', jsonMode, 'graph hold') || 'orchestrator';
        const res = holdGraph({
          graph,
          graphPath,
          reason,
          release: Boolean(flags.release),
          actor,
          repoDir,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `graph hold: held=${res.held} graph=${res.graph_id || 'unknown'} reason="${res.hold?.reason || ''}"`
            : `graph hold error: ${res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'reconcile') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph reconcile');
        const effectiveRepoDir = inferGitRepoFromStateFile(repoDir, graphPath, flags.graph !== undefined);
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'graph reconcile');
        const res = reconcileGraph(graph, { repoDir: effectiveRepoDir, baseDir: baseDirArg });
        if (dryRun) res.dry_run = true;
        emit(res, jsonMode, [
          `graph reconcile: reconciled=${res.reconciled} drifts=${res.drifts.length}`,
          ...res.drifts.map((d) => `  DRIFT [${d.code}] ${d.id}: ${d.message}`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown graph subcommand: ${sub}` }, jsonMode, [`Unknown graph subcommand: ${sub}`]);
      return 2;
    }

  return undefined;
}
