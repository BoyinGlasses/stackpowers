import { cleanupArena, evaluateArena, prepareArena } from '../arena/index.mjs';
import {
  emit,
  emitCommandHelp,
  parseIntFlag,
  requireNonEmptyFlag,
  resolveOptionalRepoDir,
} from './helpers.mjs';

const VALID_SUBS = new Set(['prepare', 'evaluate', 'cleanup']);

export async function handleArenaCommand({ cmd, sub, flags, jsonMode, dryRun }) {
  if (cmd !== 'arena') return undefined;
  if (flags.help) return emitCommandHelp('arena', jsonMode);

  if (!sub || !VALID_SUBS.has(sub)) {
    const hint = 'node bin/sp.mjs arena prepare --candidates a,b --repo . --json';
    emit(
      {
        ok: false,
        error: `arena requires subcommand prepare|evaluate|cleanup (got "${sub || '(none)'}")`,
        hint,
      },
      jsonMode,
      ['Error: arena requires subcommand prepare|evaluate|cleanup', `Hint: ${hint}`],
    );
    return 2;
  }

  const repoDir = resolveOptionalRepoDir(flags, jsonMode, `arena ${sub}`) || process.cwd();

  if (sub === 'prepare') {
    const candidatesRaw = requireNonEmptyFlag(flags, 'candidates', jsonMode, 'arena prepare');
    if (!candidatesRaw) {
      emit(
        { ok: false, error: 'arena prepare requires --candidates a,b[,c]' },
        jsonMode,
        ['Error: arena prepare requires --candidates a,b[,c]'],
      );
      return 2;
    }
    const arenaId = requireNonEmptyFlag(flags, 'id', jsonMode, 'arena prepare');
    const res = prepareArena({ candidates: candidatesRaw, repoDir, arenaId, dryRun });
    emit(res, jsonMode, [
      res.ok
        ? `arena prepare: id=${res.arena_id} base=${res.base_sha.slice(0, 8)} candidates=[${res.candidates.join(', ')}]${res.dry_run ? ' (dry-run)' : ''}`
        : `arena prepare: ERROR ${res.error}`,
      ...(res.ok ? Object.entries(res.worktrees || {}).map(([k, v]) => `  ${k}: ${v}`) : []),
    ]);
    return res.exitCode ?? (res.ok ? 0 : 2);
  }

  if (sub === 'evaluate') {
    const arenaRef = requireNonEmptyFlag(flags, 'arena', jsonMode, 'arena evaluate');
    if (!arenaRef) {
      emit(
        { ok: false, error: 'arena evaluate requires --arena <id|path>' },
        jsonMode,
        ['Error: arena evaluate requires --arena <id|path>'],
      );
      return 2;
    }
    const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'arena evaluate');
    const driver = requireNonEmptyFlag(flags, 'driver', jsonMode, 'arena evaluate');
    const perfCmd = requireNonEmptyFlag(flags, 'perf-cmd', jsonMode, 'arena evaluate');
    const trials = parseIntFlag(flags, 'trials', jsonMode, 'arena evaluate', { min: 1, max: 50 });
    const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'arena evaluate');

    const res = evaluateArena({
      arenaRef,
      contractPath,
      driver,
      perfCmd,
      trials: trials ?? 3,
      repoDir,
      outPath,
      dryRun,
    });
    emit(res, jsonMode, [
      res.ok
        ? `arena evaluate: id=${res.arena_id} base=${res.base.label} (${res.base.candidate}) diff_loc=${res.base.metrics.diff_loc} blast=${res.base.metrics.blast_radius}`
        : `arena evaluate: ${res.verdict || 'FAIL'}${res.error ? ` ${res.error}` : ' (no passing candidate)'}`,
      ...(res.blind_matrix || []).map(
        (m) => `  ${m.label}: verify=${m.verification_verdict} garden=${m.garden_violations} blast=${m.blast_radius} diff_loc=${m.diff_loc} perf_med=${m.perf_median_ms}`,
      ),
    ]);
    return res.exitCode ?? (res.ok ? 0 : 1);
  }

  if (sub === 'cleanup') {
    const arenaRef = requireNonEmptyFlag(flags, 'arena', jsonMode, 'arena cleanup');
    if (!arenaRef) {
      emit(
        { ok: false, error: 'arena cleanup requires --arena <id|path>' },
        jsonMode,
        ['Error: arena cleanup requires --arena <id|path>'],
      );
      return 2;
    }
    const res = cleanupArena({ arenaRef, repoDir, dryRun });
    emit(res, jsonMode, [
      res.ok
        ? `arena cleanup: id=${res.arena_id} removed=${(res.removed_worktrees || []).length} worktree(s)${res.dry_run ? ' (dry-run)' : ''}`
        : `arena cleanup: ERROR ${res.error}`,
    ]);
    return res.exitCode ?? (res.ok ? 0 : 2);
  }

  return 2;
}
