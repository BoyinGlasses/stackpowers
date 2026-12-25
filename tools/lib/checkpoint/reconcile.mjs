import fs from 'node:fs';
import path from 'node:path';
import { isNonEmptyString, matchesCheckpointIntent, probeGitState } from './validate.mjs';
import { loadCheckpoint } from './store.mjs';

export function reconcileCheckpoint({
  filePath = null,
  repoDir = null,
  contract = null,
  baseDir = null,
  strict = false,
} = {}) {
  const loaded = loadCheckpoint({ filePath, repoDir });
  if (loaded.exitCode === 2) {
    return {
      ok: false,
      valid: false,
      reconciled: false,
      exitCode: 2,
      file: loaded.file,
      git_head: null,
      git_branch: null,
      git_dirty: null,
      dirty_files: [],
      drift: [],
      warnings: [],
      artifact_checks: [],
      checkpoint: null,
      error: loaded.error,
      errors: loaded.errors,
    };
  }

  if (!loaded.valid) {
    return {
      ok: false,
      valid: false,
      reconciled: false,
      exitCode: 1,
      file: loaded.file,
      git_head: null,
      git_branch: null,
      git_dirty: null,
      dirty_files: [],
      drift: [{ code: 'CHECKPOINT_SCHEMA_INVALID', message: 'Checkpoint failed 10-field schema validation' }],
      warnings: [],
      artifact_checks: [],
      checkpoint: loaded.checkpoint,
      errors: loaded.errors,
    };
  }

  const cp = loaded.checkpoint;
  const targetRepo = repoDir ? path.resolve(repoDir) : process.cwd();
  const ignoreRepoRelPaths = [];
  try {
    const repoReal = fs.existsSync(targetRepo) ? fs.realpathSync.native(targetRepo) : targetRepo;
    const fileReal = fs.existsSync(loaded.file) ? fs.realpathSync.native(loaded.file) : path.resolve(loaded.file);
    const rel = path.relative(repoReal, fileReal).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      ignoreRepoRelPaths.push(rel);
    }
  } catch {
    // ignore path normalization fallback
  }
  const git = probeGitState(targetRepo, { ignoreRepoRelPaths, ignoreCanonicalUntrackedState: true });
  if (!git.isGitRepo) {
    return {
      ok: false,
      valid: true,
      reconciled: false,
      exitCode: 2,
      file: loaded.file,
      git_head: null,
      git_branch: null,
      git_dirty: null,
      dirty_files: [],
      drift: [],
      warnings: [],
      artifact_checks: [],
      checkpoint: cp,
      error: `Target directory is not a git repository: ${targetRepo}`,
      errors: [{ code: 'NOT_A_GIT_REPO', message: `Target directory is not a git repository: ${targetRepo}` }],
    };
  }

  const drift = [];
  const warnings = [];
  const artifactChecks = [];

  if (cp.ownership.artifact_identity !== git.head) {
    drift.push({
      code: 'GIT_HEAD_DRIFT',
      field: 'ownership.artifact_identity',
      expected: git.head,
      actual: cp.ownership.artifact_identity,
      message: `Checkpoint artifact_identity (${cp.ownership.artifact_identity}) does not match live git HEAD (${git.head})`,
    });
  }

  if (git.dirty) {
    drift.push({
      code: 'GIT_DIRTY_WORKING_TREE',
      field: 'git_status',
      dirty_files: git.dirtyFiles,
      message: `Working tree has ${git.dirtyFiles.length} uncommitted change(s)`,
    });
  }

  if (cp.ownership.branch !== git.branch) {
    drift.push({
      code: 'GIT_BRANCH_DRIFT',
      field: 'ownership.branch',
      expected: git.branch,
      actual: cp.ownership.branch,
      message: `Checkpoint branch (${cp.ownership.branch}) does not match current branch (${git.branch})`,
    });
  }

  if (contract) {
    if (!isNonEmptyString(contract.id) || cp.goal_intent.contract_id !== contract.id) {
      drift.push({
        code: 'CONTRACT_ID_DRIFT',
        field: 'goal_intent.contract_id',
        expected: contract.id,
        actual: cp.goal_intent.contract_id,
        message: `Checkpoint contract_id (${cp.goal_intent.contract_id}) != contract.id (${contract.id})`,
      });
    }
    if ((contract.task_id !== undefined && !isNonEmptyString(contract.task_id)) || cp.goal_intent.task_id !== contract.task_id) {
      drift.push({
        code: 'TASK_ID_DRIFT',
        field: 'goal_intent.task_id',
        expected: contract.task_id ?? null,
        actual: cp.goal_intent.task_id ?? null,
        message: 'Checkpoint task_id does not match the active task',
      });
    }
    if (!matchesCheckpointIntent(cp.goal_intent, contract)) {
      drift.push({
        code: 'CONTRACT_INTENT_DRIFT',
        field: 'goal_intent.original_intent',
        message: 'Checkpoint original intent does not match the active contract or its declared digest',
      });
    }
    if (!Number.isSafeInteger(contract.revision) || cp.goal_intent.contract_revision !== contract.revision) {
      drift.push({
        code: 'CONTRACT_REVISION_DRIFT',
        field: 'goal_intent.contract_revision',
        expected: contract.revision,
        actual: cp.goal_intent.contract_revision,
        message: `Checkpoint contract_revision (${cp.goal_intent.contract_revision}) != contract.revision (${contract.revision})`,
      });
    }
  }

  const resolveWithRealAncestors = (targetPath) => {
    const abs = path.resolve(targetPath);
    if (fs.existsSync(abs)) return fs.realpathSync.native(abs);
    const parts = [];
    let cur = abs;
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      parts.unshift(path.basename(cur));
      cur = parent;
    }
    const baseReal = fs.existsSync(cur) ? fs.realpathSync.native(cur) : cur;
    return path.join(baseReal, ...parts);
  };

  const repoReal = resolveWithRealAncestors(targetRepo);
  const isPathInsideRepo = (candidateAbs) => {
    const targetReal = resolveWithRealAncestors(candidateAbs);
    const rel = path.relative(repoReal, targetReal);
    if (!rel) return true;
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
      return false;
    }
    return true;
  };

  const checkBase = baseDir ? path.resolve(baseDir) : targetRepo;
  for (const rel of cp.files_to_read) {
    const resolvedPath = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(checkBase, rel);
    const insideRepo = isPathInsideRepo(resolvedPath);
    const exists = fs.existsSync(resolvedPath);
    artifactChecks.push({ kind: 'files_to_read', path: rel, exists, escapes_repo: !insideRepo });
    if (!insideRepo) {
      const finding = {
        code: 'PATH_ESCAPES_REPO',
        field: 'files_to_read',
        path: rel,
        message: `Path in files_to_read escapes repository root: ${rel}`,
      };
      warnings.push(finding);
      if (strict) drift.push(finding);
    }
    if (!exists) {
      const finding = {
        code: 'MISSING_FILE_TO_READ',
        field: 'files_to_read',
        path: rel,
        message: `Referenced file in files_to_read does not exist: ${rel}`,
      };
      warnings.push(finding);
      if (strict) drift.push(finding);
    }
  }

  for (const item of cp.verified_state.items) {
    const evPath = path.isAbsolute(item.evidence_pointer)
      ? path.resolve(item.evidence_pointer)
      : path.resolve(checkBase, item.evidence_pointer);
    const evInsideRepo = isPathInsideRepo(evPath);
    const evExists = fs.existsSync(evPath);
    artifactChecks.push({
      kind: 'evidence_pointer',
      what: item.what,
      path: item.evidence_pointer,
      exists: evExists,
      escapes_repo: !evInsideRepo,
    });
    if (!evInsideRepo) {
      const finding = {
        code: 'PATH_ESCAPES_REPO',
        field: 'verified_state.items.evidence_pointer',
        path: item.evidence_pointer,
        message: `Evidence pointer escapes repository root: ${item.evidence_pointer}`,
      };
      warnings.push(finding);
      if (strict) drift.push(finding);
    }
    if (!evExists) {
      const finding = {
        code: 'MISSING_EVIDENCE_POINTER',
        field: 'verified_state.items.evidence_pointer',
        path: item.evidence_pointer,
        message: `Evidence pointer does not exist on disk: ${item.evidence_pointer}`,
      };
      warnings.push(finding);
      if (strict) drift.push(finding);
    }
    if (item.verdict === 'PASS' && item.revision !== git.head) {
      const finding = {
        code: 'STALE_VERIFIED_ITEM_REVISION',
        field: 'verified_state.items.revision',
        what: item.what,
        expected: git.head,
        actual: item.revision,
        message: `Verified item "${item.what}" revision (${item.revision}) != live HEAD (${git.head})`,
      };
      warnings.push(finding);
      if (strict) drift.push(finding);
    }
  }

  const reconciled = drift.length === 0;
  return {
    ok: reconciled,
    valid: true,
    reconciled,
    exitCode: reconciled ? 0 : 1,
    file: loaded.file,
    git_head: git.head,
    git_branch: git.branch,
    git_dirty: git.dirty,
    dirty_files: git.dirtyFiles,
    drift,
    warnings,
    artifact_checks: artifactChecks,
    checkpoint: cp,
    errors: [],
  };
}
