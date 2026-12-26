import { addLesson, listLessons, verifyLessons } from '../learn/index.mjs';
import {
  emit,
  emitCommandHelp,
  requireNonEmptyFlag,
  resolveOptionalRepoDir,
} from './helpers.mjs';

const VALID_SUBS = new Set(['add', 'list', 'verify']);

export async function handleLearnCommand({ cmd, sub, flags, jsonMode, dryRun }) {
  if (cmd !== 'learn') return undefined;
  if (flags.help) return emitCommandHelp('learn', jsonMode);

  if (!sub || !VALID_SUBS.has(sub)) {
    const hint = 'node bin/sp.mjs learn list --repo . --json';
    emit(
      {
        ok: false,
        error: `learn requires subcommand add|list|verify (got "${sub || '(none)'}")`,
        hint,
      },
      jsonMode,
      ['Error: learn requires subcommand add|list|verify', `Hint: ${hint}`],
    );
    return 2;
  }

  const repoDir = resolveOptionalRepoDir(flags, jsonMode, `learn ${sub}`) || process.cwd();

  if (sub === 'add') {
    const kind = requireNonEmptyFlag(flags, 'kind', jsonMode, 'learn add');
    if (!kind) {
      emit(
        { ok: false, error: 'learn add requires --kind layer-boundary|forbidden-package|canonical-helper|forbidden-pattern' },
        jsonMode,
        ['Error: learn add requires --kind layer-boundary|forbidden-package|canonical-helper|forbidden-pattern'],
      );
      return 2;
    }
    const res = addLesson({
      repoDir,
      kind,
      id: requireNonEmptyFlag(flags, 'id', jsonMode, 'learn add'),
      fromGlob: requireNonEmptyFlag(flags, 'from-glob', jsonMode, 'learn add'),
      forbidImport: requireNonEmptyFlag(flags, 'forbid-import', jsonMode, 'learn add'),
      pkg: requireNonEmptyFlag(flags, 'package', jsonMode, 'learn add'),
      pattern: requireNonEmptyFlag(flags, 'pattern', jsonMode, 'learn add'),
      prefer: requireNonEmptyFlag(flags, 'prefer', jsonMode, 'learn add'),
      glob: requireNonEmptyFlag(flags, 'glob', jsonMode, 'learn add'),
      message: requireNonEmptyFlag(flags, 'message', jsonMode, 'learn add'),
      positiveSample: requireNonEmptyFlag(flags, 'positive-sample', jsonMode, 'learn add'),
      negativeSample: requireNonEmptyFlag(flags, 'negative-sample', jsonMode, 'learn add'),
      dryRun,
    });
    emit(res, jsonMode, [
      res.ok
        ? `learn add: kind=${res.kind} ${res.deduplicated ? 'deduplicated' : 'added'}${res.dry_run ? ' (dry-run)' : ''} -> ${res.invariants_path}`
        : `learn add: FAILED (${res.code || 'ERROR'}): ${res.error}`,
    ]);
    return res.exitCode ?? (res.ok ? 0 : 1);
  }

  if (sub === 'list') {
    const res = listLessons({ repoDir });
    emit(res, jsonMode, [
      res.ok
        ? `learn list: ${res.total} lesson(s) in ${res.invariants_path}${res.exists ? '' : ' (absent)'}`
        : `learn list: ERROR ${res.error}`,
      ...(res.lessons || []).map((l) => `  [${l.kind}] ${typeof l.rule === 'string' ? l.rule : JSON.stringify(l.rule)}`),
    ]);
    return res.exitCode ?? (res.ok ? 0 : 1);
  }

  if (sub === 'verify') {
    const diffBase = requireNonEmptyFlag(flags, 'diff-base', jsonMode, 'learn verify');
    const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'learn verify');
    const res = verifyLessons({ repoDir, diffBase, contractPath });
    emit(res, jsonMode, [
      res.ok
        ? `learn verify: PASS (${res.checked} rule(s) checked)`
        : `learn verify: ${res.verdict || 'FAIL'} (issues=${(res.issues || []).length}, scope_violations=${(res.scope_violations || []).length})`,
      ...(res.issues || []).map((i) => `  ISSUE [${i.code}]: ${i.detail}`),
      ...(res.scope_violations || []).map((v) => `  VIOLATION [${v.code}] ${v.file}: ${v.detail}`),
    ]);
    return res.exitCode ?? (res.ok ? 0 : 1);
  }

  return 2;
}
