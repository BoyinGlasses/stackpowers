import path from 'node:path';
import {
  cancelSwarmTask, execSwarmTask, exploreSwarm, getSwarmStatus, mergeSwarm,
  prepareSwarm, recoverSwarmTask, runSwarm, runSwarmDoctor, steerSwarmTask,
} from '../swarm-runner.mjs';
import { configureSwarmProfile } from '../dispatch.mjs';
import { emit, emitCommandHelp, parseIntFlag, requireNonEmptyFlag, resolveOptionalRepoDir } from './helpers.mjs';

export async function handleSwarmCommand({ cmd, sub, flags, jsonMode, dryRun }) {
    if (cmd === 'swarm') {
      if (flags.help) return emitCommandHelp('swarm', jsonMode);
      const validSubs = new Set(['doctor', 'configure', 'explore', 'prepare', 'exec', 'run', 'status', 'cancel', 'recover', 'steer', 'merge']);
      if (!sub || !validSubs.has(sub)) {
        const hint = 'node bin/sp.mjs swarm doctor --repo . --json';
        emit(
          { ok: false, error: `swarm requires subcommand doctor|configure|explore|prepare|exec|run|status|cancel|recover|steer|merge (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: swarm requires subcommand doctor|configure|explore|prepare|exec|run|status|cancel|recover|steer|merge', `Hint: ${hint}`],
        );
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `swarm ${sub}`) || process.cwd();
      const graphPath = requireNonEmptyFlag(flags, 'graph', jsonMode, `swarm ${sub}`);
      const profilePath = requireNonEmptyFlag(flags, 'profile', jsonMode, `swarm ${sub}`);
      const worktreeRoot = requireNonEmptyFlag(flags, 'worktree-root', jsonMode, `swarm ${sub}`);
      const workerSpec = requireNonEmptyFlag(flags, 'worker', jsonMode, `swarm ${sub}`);
      const reviewerSpec = requireNonEmptyFlag(flags, 'reviewer', jsonMode, `swarm ${sub}`);
      const explorerSpec = requireNonEmptyFlag(flags, 'explorer', jsonMode, `swarm ${sub}`);
      const trustRepoProfile = Boolean(flags['trust-repo-profile']);

      if (sub === 'configure') {
        const scope = requireNonEmptyFlag(flags, 'scope', jsonMode, 'swarm configure') || 'user';
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm configure', { min: 1, max: 16 });
        const res = configureSwarmProfile({
          repoDir,
          scope,
          workerSpec,
          reviewerSpec,
          explorerSpec,
          maxConcurrency: maxConc,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm configure: scope=${res.scope} path=${res.profile_path} worker=${res.worker || 'unchanged'} reviewer=${res.reviewer || 'unchanged'} explorer=${res.explorer || 'unchanged'}${res.dry_run ? ' (dry-run)' : ''}`
            : `swarm configure: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'explore') {
        const promptArg = requireNonEmptyFlag(flags, 'prompt', jsonMode, 'swarm explore');
        if (!promptArg) {
          emit({ ok: false, error: 'swarm explore requires --prompt "<question>"' }, jsonMode, [
            'Error: swarm explore requires --prompt "<question>"',
          ]);
          return 2;
        }
        const pathsArg = requireNonEmptyFlag(flags, 'paths', jsonMode, 'swarm explore');
        const maxBytes = parseIntFlag(flags, 'max-bytes', jsonMode, 'swarm explore', { min: 512, max: 8192 });
        const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'swarm explore');
        const res = await exploreSwarm({
          repoDir,
          prompt: promptArg,
          paths: pathsArg ? pathsArg.split(',').map((s) => s.trim()).filter(Boolean) : [],
          explorerSpec,
          profilePath,
          trustRepoProfile,
          worktreeRoot,
          outPath: outArg,
          maxBytes: maxBytes ?? 2048,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? (res.dry_run
                ? `swarm explore (dry-run): actor=${res.actor_id} (${res.harness}${res.model ? `:${res.model}` : ''}) head=${res.head_sha}`
                : `swarm explore: actor=${res.actor_id} (${res.byte_count}B)${res.out_path ? ` -> ${res.out_path}` : ''}\n${res.map || ''}`)
            : `swarm explore: FAILED (${res.code || res.status || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'doctor') {
        const res = await runSwarmDoctor({
          repoDir,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          explorerSpec,
          live: Boolean(flags.live),
        });
        emit(res, jsonMode, [
          `swarm doctor: status=${res.status || (res.ok ? 'OK' : 'FAIL')}`,
          ...Object.entries(res.dispatch_capabilities || {}).map(
            ([k, v]) => `  ${k}: probe=${v.probe_status} available=${v.available}${v.version ? ` (${v.version})` : ''}`,
          ),
          ...(res.warnings || []).map((w) => `  WARN: ${w}`),
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'prepare') {
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm prepare', { min: 1, max: 16 });
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm prepare');
        const res = prepareSwarm({
          repoDir,
          graphPath,
          baseRef,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          maxConcurrency: maxConc,
          noPilot: Boolean(flags['no-pilot']),
          worktreeRoot,
          reset: Boolean(flags.reset),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm prepare: graph=${res.graph_id} pilot=${res.pilot_mode} prepared=${res.plans.length}/${res.ready_count}`
            : `swarm prepare: ERROR ${res.error || res.reason}`,
          ...(res.plans || []).map((p) => `  ${p.task_id}: actor=${p.actor_id} (${p.harness}) worktree=${p.worktree}`),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'exec') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm exec');
        if (!taskId) {
          emit({ ok: false, error: 'swarm exec requires --task <id>' }, jsonMode, ['Error: swarm exec requires --task <id>']);
          return 2;
        }
        const role = requireNonEmptyFlag(flags, 'role', jsonMode, 'swarm exec') || 'worker-owner';
        const tier = requireNonEmptyFlag(flags, 'tier', jsonMode, 'swarm exec');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm exec');
        const res = await execSwarmTask({
          repoDir,
          graphPath,
          taskId,
          baseRef,
          role,
          tier,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          worktreeRoot,
          reset: Boolean(flags.reset),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm exec: task=${res.task_id} role=${res.role} state=${res.state || 'ok'}${res.verdict ? ` verdict=${res.verdict}` : ''}`
            : `swarm exec: task=${taskId} FAILED (${res.code || res.state || 'error'}): ${res.error || res.summary || 'failed'}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'run') {
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm run', { min: 1, max: 16 });
        const maxRounds = parseIntFlag(flags, 'max-rounds', jsonMode, 'swarm run', { min: 1, max: 500 });
        const staggerMs = parseIntFlag(flags, 'stagger-ms', jsonMode, 'swarm run', { min: 0, max: 30000 });
        const backoffMs = parseIntFlag(flags, 'backoff-ms', jsonMode, 'swarm run', { min: 0, max: 60000 });
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm run');
        const res = await runSwarm({
          repoDir,
          graphPath,
          baseRef,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          maxConcurrency: maxConc,
          staggerMs,
          backoffMs,
          noPilot: Boolean(flags['no-pilot']),
          maxRounds: maxRounds ?? 12,
          worktreeRoot,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm run: graph=${res.graph_id} all_accepted=${res.all_accepted} rounds=${res.rounds_completed} backoffs=${res.adaptive_backoffs || 0}`
            : `swarm run: graph=${res.graph_id || 'unknown'} held=${res.held || false} all_accepted=${res.all_accepted || false}${res.error ? ` error=${res.error}` : ''}`,
          ...(res.node_states || []).map((n) => `  ${n.id}: state=${n.state} owner=${n.owner || 'none'}`),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'status') {
        const limit = parseIntFlag(flags, 'limit', jsonMode, 'swarm status', { min: 1, max: 1000 });
        const res = getSwarmStatus({
          repoDir,
          graphPath,
          limit: limit ?? 15,
        });
        const boardLines = res.ok && flags.board
          ? [
              `SWARM BOARD  graph=${res.graph_id}  rev=${res.graph_revision}  held=${res.held}  seq=${res.board_last_seq}  cost/PR=${res.budget?.cost_per_accepted_pr}`,
              'TASK                 STATE           LIVE         TURNS    ELAPSED  HARNESS/MODEL                    LAST EVENT',
              ...(res.board_rows || []).map((r) =>
                `${r.id.slice(0, 20).padEnd(20)} ${String(r.state).padEnd(15)} ${String(r.live_status).padEnd(12)} ${String(r.turns).padEnd(8)} ${String(r.elapsed_sec !== null ? `${r.elapsed_sec}s` : '-').padEnd(8)} ${`${r.harness}/${r.model}`.slice(0, 32).padEnd(32)} ${r.last_event}`,
              ),
            ]
          : [
              res.ok
                ? `swarm status: graph=${res.graph_id} rev=${res.graph_revision} held=${res.held} seq=${res.board_last_seq} cost_per_pr=${res.budget?.cost_per_accepted_pr}`
                : `swarm status: ERROR ${res.error}`,
              ...(res.nodes || []).map((n) => `  ${n.id}: ${n.state} owner=${n.owner || 'none'} branch=${n.branch}`),
            ];
        emit(res, jsonMode, boardLines);
        return res.exitCode ?? 0;
      }

      if (sub === 'cancel') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm cancel');
        if (!taskId) {
          emit({ ok: false, error: 'swarm cancel requires --task <id>' }, jsonMode, ['Error: swarm cancel requires --task <id>']);
          return 2;
        }
        const dispatchIdArg = requireNonEmptyFlag(flags, 'dispatch-id', jsonMode, 'swarm cancel');
        const reasonArg = requireNonEmptyFlag(flags, 'reason', jsonMode, 'swarm cancel') || 'Canceled by orchestrator';
        const res = cancelSwarmTask({
          repoDir,
          graphPath,
          taskId,
          dispatchId: dispatchIdArg,
          reason: reasonArg,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm cancel: task=${res.task_id} state=${res.state || res.target_state} killed_pid=${res.killed_pid || res.would_kill_pid || 'none'}`
            : `swarm cancel: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'recover') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm recover');
        if (!taskId) {
          emit({ ok: false, error: 'swarm recover requires --task <id>' }, jsonMode, ['Error: swarm recover requires --task <id>']);
          return 2;
        }
        const roleArg = requireNonEmptyFlag(flags, 'role', jsonMode, 'swarm recover') || 'auto';
        const reasonArg = requireNonEmptyFlag(flags, 'reason', jsonMode, 'swarm recover') || 'Recovered stale claim after process death';
        const res = recoverSwarmTask({
          repoDir,
          graphPath,
          taskId,
          role: roleArg,
          reason: reasonArg,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm recover: task=${res.task_id} recovered=${res.recovered} state=${res.state || res.target_state}${res.dead_pid ? ` dead_pid=${res.dead_pid}` : ''}`
            : `swarm recover: BLOCKED (${res.code || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'steer') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm steer');
        const noteArg = requireNonEmptyFlag(flags, 'note', jsonMode, 'swarm steer');
        if (!taskId || !noteArg) {
          emit({ ok: false, error: 'swarm steer requires --task <id> and --note "<instruction>"' }, jsonMode, [
            'Error: swarm steer requires --task <id> and --note "<instruction>"',
          ]);
          return 2;
        }
        const res = steerSwarmTask({
          repoDir,
          graphPath,
          taskId,
          note: noteArg,
          cancelActive: !Boolean(flags['no-cancel']),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm steer: task=${res.task_id} state=${res.state} canceled=${res.canceled || false} note="${res.note}"`
            : `swarm steer: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'merge') {
        const targetBranch = requireNonEmptyFlag(flags, 'target', jsonMode, 'swarm merge');
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, 'swarm merge');
        const ciPath = requireNonEmptyFlag(flags, 'ci', jsonMode, 'swarm merge');
        const res = mergeSwarm({
          repoDir,
          graphPath,
          targetBranch,
          authority,
          ciPath,
          profilePath,
          trustRepoProfile,
          dryRun,
          cleanupWorktrees: flags['no-cleanup'] ? false : undefined,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm merge: target=${res.target_branch} ` + (res.dry_run
                ? `dry-run planned=${res.merge_order.length}${res.reconcile_order?.length ? ` reconcile=${res.reconcile_order.length}` : ''} pending=[${res.pending.join(', ')}]`
                : `merged=${res.merged_count}${res.reconciled_count ? ` reconciled=${res.reconciled_count}` : ''} pending=[${res.pending.join(', ')}] stack_landed=${res.stack_landed}`)
            : `swarm merge: BLOCKED (${res.code || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }
    }

  return undefined;
}
