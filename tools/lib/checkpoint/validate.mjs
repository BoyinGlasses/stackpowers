import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hasValidIntentBinding, matchesReceiptIntent } from '../contract-identity.mjs';
import { unquoteGitPath } from '../diff-core.mjs';

export const REQUIRED_CHECKPOINT_FIELDS = [
  'goal_intent',
  'non_goals_authority',
  'ownership',
  'implementation_status',
  'verified_state',
  'decisions',
  'rejected_hypotheses',
  'open_blockers',
  'budget_next_step',
  'files_to_read',
];

export const REQUIRED_CHECKPOINT_SECTIONS = REQUIRED_CHECKPOINT_FIELDS;

export const VALID_CHECKPOINT_STAGES = new Set([
  'proposed',
  'implemented',
  'verified',
  'accepted',
  'merge-ready',
  'merged',
  'blocked',
]);

export const VALID_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

// The stored ID and revision are necessary but not sufficient. A subtask
// narrows that binding; never infer one from a host session or a ledger.
function matchesTaskBinding(binding, contract) {
  return isNonEmptyString(contract?.id) && binding?.contract_id === contract.id &&
    Number.isSafeInteger(contract.revision) && contract.revision >= 1 &&
    binding.contract_revision === contract.revision &&
    (contract.task_id === undefined || isNonEmptyString(contract.task_id)) &&
    binding.task_id === contract.task_id;
}

export function matchesCheckpointIntent(goal, contract) {
  // A checkpoint already stores the original text. Legacy contracts may omit it.
  return hasValidIntentBinding(contract) &&
    (contract.intent === undefined || goal.original_intent === contract.intent);
}

export function matchesCheckpointTask(goal, contract) {
  return matchesTaskBinding(goal, contract) && matchesCheckpointIntent(goal, contract);
}

export function matchesReceiptTask(receipt, contract) {
  return matchesTaskBinding(receipt, contract) && matchesReceiptIntent(receipt, contract);
}

export function normalizeStageInput(stage) {
  if (!isNonEmptyString(stage)) return stage;
  const lower = stage.trim().toLowerCase();
  return VALID_CHECKPOINT_STAGES.has(lower) ? lower : stage;
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isStringArray(v, { minItemLength = 0 } = {}) {
  if (!Array.isArray(v)) return false;
  return v.every((item) => typeof item === 'string' && (minItemLength === 0 || item.trim().length >= minItemLength));
}

function runGit(repoDir, args) {
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    return { ok: true, stdout: out };
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : err.message,
    };
  }
}

function parsePorcelainPath(line) {
  const raw = String(line || '');
  let p = raw.slice(3).trim();
  if (!raw.startsWith('?? ')) {
    let inQuote = false;
    for (let i = 0; i < p.length; i++) {
      const ch = p[i];
      if (inQuote) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '"') inQuote = false;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        continue;
      }
      if (p.startsWith(' -> ', i)) {
        p = p.slice(i + 4).trim();
        break;
      }
    }
  }
  return unquoteGitPath(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

const CANONICAL_UNTRACKED_STACKPOWERS_RE =
  /^\.stackpowers\/(?:runs\/.+|(?:contract|task-graph|feature-map|checkpoint|receipt|evidence|evidence-receipt|gardening-queue|metrics|perf-report|history|ketchup|ci-(?:pass|fail|pending))\.json|(?:checkpoint|deferred-work|ketchup)\.md|verify\.log)$/;

export function probeGitState(repoDir, { ignoreRepoRelPaths = [], ignoreCanonicalUntrackedState = false } = {}) {
  if (!repoDir) return { isGitRepo: false, head: null, branch: null, dirty: false, dirtyFiles: [] };
  const resolved = path.resolve(repoDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { isGitRepo: false, head: null, branch: null, dirty: false, dirtyFiles: [] };
  }
  const headRes = runGit(resolved, ['rev-parse', 'HEAD']);
  if (!headRes.ok || !headRes.stdout.trim()) {
    return { isGitRepo: false, head: null, branch: null, dirty: false, dirtyFiles: [] };
  }
  const branchRes = runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusRes = runGit(resolved, ['-c', 'core.quotePath=false', 'status', '--porcelain', '-uall']);
  const ignored = new Set(ignoreRepoRelPaths.map((p) => String(p).replace(/\\/g, '/')));
  const dirtyFiles = statusRes.ok
    ? statusRes.stdout
        .split(/\r?\n/)
        .map((line) => line.replace(/\r$/, ''))
        .filter((line) => {
          if (line.length === 0) return false;
          const rel = parsePorcelainPath(line);
          if (ignored.has(rel)) return false;
          if (ignoreCanonicalUntrackedState && line.startsWith('?? ') && CANONICAL_UNTRACKED_STACKPOWERS_RE.test(rel)) {
            return false;
          }
          return true;
        })
    : [];

  return {
    isGitRepo: true,
    head: headRes.stdout.trim(),
    branch: branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD',
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

export function validateCheckpoint(checkpoint) {
  const errors = [];
  if (!isPlainObject(checkpoint)) {
    return {
      valid: false,
      errors: [{ code: 'E08_INVALID_OBJECT', field: 'checkpoint', message: 'Checkpoint must be a JSON object' }],
    };
  }

  for (const field of REQUIRED_CHECKPOINT_FIELDS) {
    if (checkpoint[field] === undefined || checkpoint[field] === null) {
      errors.push({
        code: 'E08_MISSING_FIELD',
        field,
        message: `Missing required checkpoint field: ${field}`,
      });
    }
  }

  if (checkpoint.goal_intent !== undefined && checkpoint.goal_intent !== null) {
    const g = checkpoint.goal_intent;
    if (!isPlainObject(g)) {
      errors.push({ code: 'E08_BAD_FIELD', field: 'goal_intent', message: 'goal_intent must be an object' });
    } else {
      if (!isNonEmptyString(g.goal)) {
        errors.push({ code: 'E08_BAD_FIELD', field: 'goal_intent.goal', message: 'goal_intent.goal must be a non-empty string' });
      }
      if (!isNonEmptyString(g.original_intent)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'goal_intent.original_intent',
          message: 'goal_intent.original_intent must be a non-empty string',
        });
      }
      if (g.contract_id !== undefined && !isNonEmptyString(g.contract_id)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'goal_intent.contract_id',
          message: 'goal_intent.contract_id must be a non-empty string when present',
        });
      }
      for (const field of ['contract_id', 'contract_revision', 'task_id', 'original_intent']) {
        if (checkpoint[field] !== undefined && checkpoint[field] !== g[field]) {
          errors.push({ code: 'E08_BAD_FIELD', field, message: 'Conflicting ' + field + ' outside goal_intent' });
        }
      }
      if (g.task_id !== undefined && !isNonEmptyString(g.task_id)) {
        errors.push({ code: 'E08_BAD_FIELD', field: 'goal_intent.task_id', message: 'task_id must be a non-empty string when present' });
      }
      if (!Number.isInteger(g.contract_revision) || g.contract_revision < 1) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'goal_intent.contract_revision',
          message: 'goal_intent.contract_revision must be an integer >= 1',
        });
      }
    }
  }

  if (checkpoint.non_goals_authority !== undefined && checkpoint.non_goals_authority !== null) {
    const ng = checkpoint.non_goals_authority;
    if (!isPlainObject(ng)) {
      errors.push({
        code: 'E08_BAD_FIELD',
        field: 'non_goals_authority',
        message: 'non_goals_authority must be an object',
      });
    } else {
      if (!isStringArray(ng.non_goals)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'non_goals_authority.non_goals',
          message: 'non_goals_authority.non_goals must be an array of strings',
        });
      }
      if (!isStringArray(ng.invariants)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'non_goals_authority.invariants',
          message: 'non_goals_authority.invariants must be an array of strings',
        });
      }
      if (!isNonEmptyString(ng.authority)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'non_goals_authority.authority',
          message: 'non_goals_authority.authority must be a non-empty string',
        });
      }
    }
  }

  if (checkpoint.ownership !== undefined && checkpoint.ownership !== null) {
    const o = checkpoint.ownership;
    if (!isPlainObject(o)) {
      errors.push({ code: 'E08_BAD_FIELD', field: 'ownership', message: 'ownership must be an object' });
    } else {
      if (!isNonEmptyString(o.owner)) {
        errors.push({ code: 'E08_BAD_FIELD', field: 'ownership.owner', message: 'ownership.owner must be a non-empty string' });
      }
      if (!isNonEmptyString(o.branch)) {
        errors.push({ code: 'E08_BAD_FIELD', field: 'ownership.branch', message: 'ownership.branch must be a non-empty string' });
      }
      if (o.worktree !== undefined && o.worktree !== null && typeof o.worktree !== 'string') {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'ownership.worktree',
          message: 'ownership.worktree must be a string or null',
        });
      }
      if (!isNonEmptyString(o.artifact_identity)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'ownership.artifact_identity',
          message: 'ownership.artifact_identity must be a non-empty string',
        });
      }
    }
  }

  if (checkpoint.implementation_status !== undefined && checkpoint.implementation_status !== null) {
    const im = checkpoint.implementation_status;
    if (!isPlainObject(im)) {
      errors.push({
        code: 'E08_BAD_FIELD',
        field: 'implementation_status',
        message: 'implementation_status must be an object',
      });
    } else {
      if (!isStringArray(im.implemented)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'implementation_status.implemented',
          message: 'implementation_status.implemented must be an array of strings',
        });
      }
      if (!isStringArray(im.not_implemented)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'implementation_status.not_implemented',
          message: 'implementation_status.not_implemented must be an array of strings',
        });
      }
      if (!VALID_CHECKPOINT_STAGES.has(im.stage)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'implementation_status.stage',
          message: `implementation_status.stage must be one of ${[...VALID_CHECKPOINT_STAGES].join('|')}`,
        });
      }
    }
  }

  if (checkpoint.verified_state !== undefined && checkpoint.verified_state !== null) {
    const vs = checkpoint.verified_state;
    if (!isPlainObject(vs) || !Array.isArray(vs.items)) {
      errors.push({
        code: 'E08_BAD_FIELD',
        field: 'verified_state',
        message: 'verified_state must be an object with an items[] array',
      });
    } else {
      vs.items.forEach((item, idx) => {
        if (!isPlainObject(item)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `verified_state.items[${idx}]`,
            message: `verified_state.items[${idx}] must be an object`,
          });
          return;
        }
        for (const k of ['what', 'how', 'revision', 'evidence_pointer']) {
          if (!isNonEmptyString(item[k])) {
            errors.push({
              code: 'E08_BAD_FIELD',
              field: `verified_state.items[${idx}].${k}`,
              message: `verified_state.items[${idx}].${k} must be a non-empty string`,
            });
          }
        }
        if (!VALID_VERDICTS.has(item.verdict)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `verified_state.items[${idx}].verdict`,
            message: `verified_state.items[${idx}].verdict must be one of ${[...VALID_VERDICTS].join('|')}`,
          });
        }
      });
    }
  }

  if (checkpoint.decisions !== undefined && checkpoint.decisions !== null) {
    if (!Array.isArray(checkpoint.decisions)) {
      errors.push({ code: 'E08_BAD_FIELD', field: 'decisions', message: 'decisions must be an array' });
    } else {
      checkpoint.decisions.forEach((entry, idx) => {
        if (!isPlainObject(entry) || !isNonEmptyString(entry.decision) || !isNonEmptyString(entry.rationale)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `decisions[${idx}]`,
            message: `decisions[${idx}] must be an object with non-empty decision and rationale`,
          });
        }
      });
    }
  }

  if (checkpoint.rejected_hypotheses !== undefined && checkpoint.rejected_hypotheses !== null) {
    if (!Array.isArray(checkpoint.rejected_hypotheses)) {
      errors.push({
        code: 'E08_BAD_FIELD',
        field: 'rejected_hypotheses',
        message: 'rejected_hypotheses must be an array',
      });
    } else {
      checkpoint.rejected_hypotheses.forEach((entry, idx) => {
        if (!isPlainObject(entry)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `rejected_hypotheses[${idx}]`,
            message: `rejected_hypotheses[${idx}] must be an object`,
          });
          return;
        }
        if (!isNonEmptyString(entry.hypothesis)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `rejected_hypotheses[${idx}].hypothesis`,
            message: `rejected_hypotheses[${idx}].hypothesis must be a non-empty string`,
          });
        }
        if (!Number.isInteger(entry.attempt) || entry.attempt < 1) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `rejected_hypotheses[${idx}].attempt`,
            message: `rejected_hypotheses[${idx}].attempt must be an integer >= 1`,
          });
        }
        if (!isNonEmptyString(entry.reason)) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `rejected_hypotheses[${idx}].reason`,
            message: `rejected_hypotheses[${idx}].reason must be a non-empty string`,
          });
        }
      });
    }
  }

  if (checkpoint.open_blockers !== undefined && checkpoint.open_blockers !== null) {
    const ob = checkpoint.open_blockers;
    if (!isPlainObject(ob)) {
      errors.push({ code: 'E08_BAD_FIELD', field: 'open_blockers', message: 'open_blockers must be an object' });
    } else {
      for (const k of ['findings', 'blockers', 'waiting_events']) {
        if (!isStringArray(ob[k])) {
          errors.push({
            code: 'E08_BAD_FIELD',
            field: `open_blockers.${k}`,
            message: `open_blockers.${k} must be an array of strings`,
          });
        }
      }
    }
  }

  if (checkpoint.budget_next_step !== undefined && checkpoint.budget_next_step !== null) {
    const b = checkpoint.budget_next_step;
    if (!isPlainObject(b)) {
      errors.push({ code: 'E08_BAD_FIELD', field: 'budget_next_step', message: 'budget_next_step must be an object' });
    } else {
      const validBudget = isNonEmptyString(b.remaining_budget) || isPlainObject(b.remaining_budget);
      if (!validBudget) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'budget_next_step.remaining_budget',
          message: 'budget_next_step.remaining_budget must be a non-empty string or object',
        });
      }
      if (!isNonEmptyString(b.authorized_next_step)) {
        errors.push({
          code: 'E08_BAD_FIELD',
          field: 'budget_next_step.authorized_next_step',
          message: 'budget_next_step.authorized_next_step must be a non-empty string',
        });
      }
    }
  }

  if (checkpoint.files_to_read !== undefined && checkpoint.files_to_read !== null) {
    if (!isStringArray(checkpoint.files_to_read, { minItemLength: 1 })) {
      errors.push({
        code: 'E08_BAD_FIELD',
        field: 'files_to_read',
        message: 'files_to_read must be an array of non-empty strings',
      });
    }
  }

  return { valid: errors.length === 0, errors };
}

// JSON.parse validates syntax but discards earlier values of repeated keys.
// Check each handoff object separately, skipping strings and decoding escaped keys.
export function parseHandoffJson(raw) {
  const parsed = JSON.parse(raw);
  const stack = [];
  for (const [token, quoted, colon] of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (colon) {
      const key = JSON.parse(quoted);
      const keys = stack.at(-1);
      if (keys.has(key)) throw new SyntaxError('Duplicate handoff field: ' + key);
      keys.add(key);
    }
  }
  return parsed;
}
