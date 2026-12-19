import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hasValidIntentBinding, matchesReceiptIntent } from './contract-identity.mjs';
import { unquoteGitPath } from './diff-core.mjs';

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

function isNonEmptyString(v) {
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

function matchesCheckpointIntent(goal, contract) {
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

function normalizeStageInput(stage) {
  if (!isNonEmptyString(stage)) return stage;
  const lower = stage.trim().toLowerCase();
  return VALID_CHECKPOINT_STAGES.has(lower) ? lower : stage;
}

function isPlainObject(v) {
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

function formatInlineList(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return '(none)';
  if (
    arr.some((item) => item.includes('; ') || /[\r\n]/.test(item) || item.trim() === '') ||
    arr[0].trim().startsWith('[') ||
    (arr.length === 1 && arr[0].trim() === '(none)')
  ) {
    return JSON.stringify(arr);
  }
  return arr.join('; ');
}

function parseInlineList(raw) {
  const s = (raw || '').trim();
  if (!s || s === '(none)') return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall through
    }
  }
  if (s.includes('; ')) {
    return s.split('; ').map((x) => x.trim()).filter(Boolean);
  }
  return [s];
}

function escInlineText(val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function unescInlineText(val) {
  return String(val ?? '').replace(/\\([\\rn])/g, (_, ch) => {
    if (ch === 'r') return '\r';
    if (ch === 'n') return '\n';
    return '\\';
  });
}

function stripTicks(val) {
  const s = (val || '').trim();
  if (s.startsWith('`') && s.endsWith('`') && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function escCell(val) {
  return escInlineText(val).replace(/\|/g, '\\|');
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next === '|') {
        cur += '|';
        i++;
        continue;
      }
      if (next === '\\') {
        cur += '\\\\';
        i++;
        continue;
      }
      cur += `\\${next}`;
      i++;
      continue;
    }
    if (inner[i] === '|') {
      cells.push(unescInlineText(cur.trim()));
      cur = '';
    } else {
      cur += inner[i];
    }
  }
  cells.push(unescInlineText(cur.trim()));
  return cells;
}

export function serializeCheckpointMarkdown(checkpoint) {
  const g = checkpoint.goal_intent || {};
  const ng = checkpoint.non_goals_authority || {};
  const o = checkpoint.ownership || {};
  const im = checkpoint.implementation_status || {};
  const vs = checkpoint.verified_state?.items || [];
  const decisions = checkpoint.decisions || [];
  const rejected = checkpoint.rejected_hypotheses || [];
  const ob = checkpoint.open_blockers || {};
  const b = checkpoint.budget_next_step || {};
  const files = checkpoint.files_to_read || [];

  const contractIdStr = g.contract_id
    ? `\`${escInlineText(g.contract_id).replace(/`/g, '\\`')}\``
    : '`(none)`';
  const remainingBudgetStr = isPlainObject(b.remaining_budget)
    ? JSON.stringify(b.remaining_budget)
    : typeof b.remaining_budget === 'string' &&
        (b.remaining_budget.trimStart().startsWith('{') || b.remaining_budget.trimStart().startsWith('"'))
      ? JSON.stringify(b.remaining_budget)
      : escInlineText(b.remaining_budget ?? '');

  const lines = [
    '# Stackpowers Checkpoint',
    '',
    '## 1. Goal / Original Intent / Contract Revision',
    `- **Goal:** ${escInlineText(g.goal ?? '')}`,
    `- **Original Intent:** ${escInlineText(g.original_intent ?? '')}`,
    ...(g.task_id !== undefined ? [`- **Task ID:** \`${escInlineText(g.task_id)}\``] : []),
    `- **Contract ID / Revision:** ${contractIdStr} (rev \`${g.contract_revision ?? 1}\`)`,
    '',
    '## 2. Non-Goals, Invariants & Current Authority',
    `- **Non-Goals:** ${formatInlineList(ng.non_goals)}`,
    `- **Invariants:** ${formatInlineList(ng.invariants)}`,
    `- **Authority:** ${escInlineText(ng.authority ?? '')}`,
    '',
    '## 3. Task Owner, Branch, Worktree & Artifact Identity',
    `- **Owner:** \`${escInlineText(o.owner ?? '')}\``,
    `- **Branch:** \`${escInlineText(o.branch ?? '')}\``,
    `- **Worktree:** \`${o.worktree ? escInlineText(o.worktree) : 'none'}\``,
    `- **Artifact Identity:** \`${escInlineText(o.artifact_identity ?? '')}\``,
    '',
    '## 4. Implementation Status',
    `- **Stage:** \`${im.stage ?? 'proposed'}\``,
    `- **Implemented:** ${formatInlineList(im.implemented)}`,
    `- **Not Implemented:** ${formatInlineList(im.not_implemented)}`,
    '',
    '## 5. Verified State',
    '| What | How | Revision | Evidence Pointer | Verdict |',
    '|---|---|---|---|---|',
    ...(vs.length > 0
      ? vs.map(
          (item) =>
            `| ${escCell(item.what)} | ${escCell(item.how)} | \`${escCell(item.revision)}\` | \`${escCell(item.evidence_pointer)}\` | \`${escCell(item.verdict)}\` |`,
        )
      : ['| (none) | - | - | - | - |']),
    '',
    '## 6. Current Decisions & Rationale',
    ...(decisions.length > 0
      ? decisions.map((d) =>
          String(d.decision).includes('**')
            ? `- ${JSON.stringify(d.decision)}: ${escInlineText(d.rationale)}`
            : `- **${escInlineText(d.decision)}**: ${escInlineText(d.rationale)}`,
        )
      : ['- (none)']),
    '',
    '## 7. Rejected Hypotheses & Relevant Attempts',
    ...(rejected.length > 0
      ? rejected.map(
          (r) =>
            `- Attempt \`${r.attempt}\` (\`${escInlineText(r.hypothesis ?? '').replace(/`/g, '\\`')}\`): ${escInlineText(r.reason)}`,
        )
      : ['- (none)']),
    '',
    '## 8. Open Findings, Blockers & Waiting Events',
    `- **Findings:** ${formatInlineList(ob.findings)}`,
    `- **Blockers:** ${formatInlineList(ob.blockers)}`,
    `- **Waiting Events:** ${formatInlineList(ob.waiting_events)}`,
    '',
    '## 9. Remaining Budget & Authorized Next Step',
    `- **Remaining Budget:** ${remainingBudgetStr}`,
    `- **Authorized Next Step:** ${escInlineText(b.authorized_next_step ?? '')}`,
    '',
    '## 10. Files & Evidence to Read When Needed',
    ...(files.length > 0 ? files.map((f) => `- \`${escInlineText(f)}\``) : ['- (none)']),
    '',
  ];

  return lines.join('\n');
}

export function parseCheckpointMarkdown(markdown) {
  const sections = new Map();
  let currentSec = null;
  for (const rawLine of String(markdown || '').split(/\r?\n/)) {
    const headingMatch = rawLine.match(/^##\s+(\d+)\.\s+(.+)$/);
    if (headingMatch) {
      currentSec = Number(headingMatch[1]);
      if (sections.has(currentSec)) throw new Error('Duplicate checkpoint section ' + currentSec);
      sections.set(currentSec, []);
      continue;
    }
    if (currentSec !== null) {
      sections.get(currentSec).push(rawLine);
    }
  }

  // Empty lists are legitimate, missing sections are not. Check before
  // filling lists so a truncated handoff cannot acquire a valid shape.
  if (REQUIRED_CHECKPOINT_FIELDS.some((_, index) => !sections.has(index + 1))) {
    throw new Error('Incomplete 10-section checkpoint');
  }

  const readField = (secNum, label) => {
    const lines = sections.get(secNum) || [];
    const prefix = `- **${label}:**`;
    if ((secNum === 1 || secNum === 4) && lines.filter(line => line.trim().startsWith(prefix)).length > 1) {
      throw new Error('Ambiguous checkpoint field: ' + label);
    }
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith(prefix)) {
        const inline = trimmed.slice(prefix.length).trim();
        if (inline) return inline;
        const subItems = [];
        for (let j = i + 1; j < lines.length; j++) {
          const sub = lines[j].match(/^\s+-\s+(.+)$/);
          if (sub) subItems.push(sub[1].trim());
          else if (lines[j].trim().startsWith('- **')) break;
        }
        return subItems.length > 0 ? subItems : '';
      }
    }
    return '';
  };

  const readListField = (secNum, label) => {
    const val = readField(secNum, label);
    if (Array.isArray(val)) return val;
    return parseInlineList(val);
  };

  const readProseField = (secNum, label) => {
    const val = readField(secNum, label);
    const raw = Array.isArray(val) ? val.join(' ').trim() : String(val || '').trim();
    return unescInlineText(raw);
  };

  const contractRaw = String(readField(1, 'Contract ID / Revision'));
  const escapedContractMatch = contractRaw.match(/^`((?:[^`\\]|\\.)*)`\s*\(rev\s*`?(\d+)`?\)$/i);
  const contractMatch = escapedContractMatch || contractRaw.match(/^`?([^`]+?)`?\s*\(rev\s*`?(\d+)`?\)$/i);
  const goalIntent = {
    goal: readProseField(1, 'Goal'),
    original_intent: readProseField(1, 'Original Intent'),
    contract_revision: contractMatch ? Number(contractMatch[2]) : 1,
  };
  const taskId = readField(1, 'Task ID');
  if (taskId) goalIntent.task_id = unescInlineText(stripTicks(taskId));
  if (contractMatch && contractMatch[1] !== '(none)') {
    goalIntent.contract_id = escapedContractMatch
      ? contractMatch[1].replace(/\\(.)/g, (_, ch) => {
          if (ch === 'r') return '\r';
          if (ch === 'n') return '\n';
          return ch;
        })
      : unescInlineText(contractMatch[1]);
  }

  const nonGoalsAuthority = {
    non_goals: readListField(2, 'Non-Goals'),
    invariants: readListField(2, 'Invariants'),
    authority: readProseField(2, 'Authority'),
  };

  const rawWorktree = unescInlineText(stripTicks(readField(3, 'Worktree')));
  const ownership = {
    owner: unescInlineText(stripTicks(readField(3, 'Owner'))),
    branch: unescInlineText(stripTicks(readField(3, 'Branch'))),
    worktree: !rawWorktree || rawWorktree === 'none' || rawWorktree === 'null' ? null : rawWorktree,
    artifact_identity: unescInlineText(stripTicks(readField(3, 'Artifact Identity'))),
  };

  const implementationStatus = {
    stage: stripTicks(readField(4, 'Stage')),
    implemented: readListField(4, 'Implemented'),
    not_implemented: readListField(4, 'Not Implemented'),
  };

  const verifiedItems = [];
  for (const line of sections.get(5) || []) {
    const cells = splitTableRow(line);
    if (!cells || cells.length < 5) continue;
    if (cells[0] === 'What' || /^-+$/.test(cells[0]) || cells[0] === '(none)') continue;
    verifiedItems.push({
      what: cells[0],
      how: cells[1],
      revision: stripTicks(cells[2]),
      evidence_pointer: stripTicks(cells[3]),
      verdict: stripTicks(cells[4]),
    });
  }

  const decisions = [];
  for (const line of sections.get(6) || []) {
    const m = line.trim().match(/^-\s+(.+)$/);
    if (!m || m[1] === '(none)') continue;
    const boldMatch = m[1].match(/^\*\*(.+?)\*\*:\s*(.+)$/);
    if (boldMatch) {
      decisions.push({
        decision: unescInlineText(boldMatch[1]),
        rationale: unescInlineText(boldMatch[2].trim()),
      });
      continue;
    }
    const quotedMatch = m[1].match(/^("(?:[^"\\]|\\.)*"):\s*(.+)$/);
    if (quotedMatch) {
      try {
        decisions.push({
          decision: JSON.parse(quotedMatch[1]),
          rationale: unescInlineText(quotedMatch[2].trim()),
        });
        continue;
      } catch {
        // fall through
      }
    }
    const colonIdx = m[1].indexOf(': ');
    if (colonIdx > 0) {
      decisions.push({
        decision: unescInlineText(m[1].slice(0, colonIdx)),
        rationale: unescInlineText(m[1].slice(colonIdx + 2).trim()),
      });
    }
  }

  const rejectedHypotheses = [];
  for (const line of sections.get(7) || []) {
    const m = line.trim().match(/^-\s+(.+)$/);
    if (!m || m[1] === '(none)') continue;
    const escapedTickMatch = m[1].match(/^Attempt\s+`(\d+)`\s+\(`((?:[^`\\]|\\.)*)`\):\s*(.+)$/);
    if (escapedTickMatch) {
      rejectedHypotheses.push({
        attempt: Number(escapedTickMatch[1]),
        hypothesis: escapedTickMatch[2].replace(/\\(.)/g, (_, ch) => {
          if (ch === 'r') return '\r';
          if (ch === 'n') return '\n';
          return ch;
        }),
        reason: unescInlineText(escapedTickMatch[3].trim()),
      });
      continue;
    }
    const tickMatch = m[1].match(/^Attempt\s+`?(\d+)`?\s+\(`(.+?)`\):\s*(.+)$/);
    const plainMatch = m[1].match(/^Attempt\s+(\d+)\s+\(([^)]+)\):\s*(.+)$/);
    const hit = tickMatch || plainMatch;
    if (hit) {
      rejectedHypotheses.push({
        attempt: Number(hit[1]),
        hypothesis: hit[2],
        reason: unescInlineText(hit[3].trim()),
      });
    }
  }

  const openBlockers = {
    findings: readListField(8, 'Findings'),
    blockers: readListField(8, 'Blockers'),
    waiting_events: readListField(8, 'Waiting Events'),
  };

  const rawBudget = String(readField(9, 'Remaining Budget') || '').trim();
  let remainingBudget = unescInlineText(rawBudget);
  if (rawBudget.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawBudget);
      if (isPlainObject(parsed)) remainingBudget = parsed;
    } catch {
      // keep unescaped string
    }
  } else if (rawBudget.startsWith('"')) {
    try {
      const parsed = JSON.parse(rawBudget);
      if (typeof parsed === 'string') remainingBudget = parsed;
    } catch {
      // keep unescaped string
    }
  }
  const budgetNextStep = {
    remaining_budget: remainingBudget,
    authorized_next_step: readProseField(9, 'Authorized Next Step'),
  };

  const filesToRead = [];
  for (const line of sections.get(10) || []) {
    const m = line.trim().match(/^-\s+(.+)$/);
    if (!m || m[1] === '(none)') continue;
    const val = unescInlineText(stripTicks(m[1]));
    if (val) filesToRead.push(val);
  }

  return {
    goal_intent: goalIntent,
    non_goals_authority: nonGoalsAuthority,
    ownership,
    implementation_status: implementationStatus,
    verified_state: { items: verifiedItems },
    decisions,
    rejected_hypotheses: rejectedHypotheses,
    open_blockers: openBlockers,
    budget_next_step: budgetNextStep,
    files_to_read: filesToRead,
  };
}

function discoverReceiptsInRepo(repoDir, contract) {
  const runsDir = path.join(path.resolve(repoDir), '.stackpowers', 'runs');
  if (!fs.existsSync(runsDir) || !fs.statSync(runsDir).isDirectory()) return [];
  const items = [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const receiptPath = path.join(runsDir, ent.name, 'receipt.json');
    if (!fs.existsSync(receiptPath)) continue;
    try {
      const receipt = parseHandoffJson(fs.readFileSync(receiptPath, 'utf8'));
      if (contract && !matchesReceiptTask(receipt, contract)) continue;
      if (
        isNonEmptyString(receipt.scenario) &&
        isNonEmptyString(receipt.command) &&
        isNonEmptyString(receipt.artifact?.identity) &&
        VALID_VERDICTS.has(receipt.verdict)
      ) {
        items.push({
          what: receipt.scenario,
          how: receipt.command,
          revision: receipt.artifact.identity,
          evidence_pointer: `.stackpowers/runs/${ent.name}/receipt.json`,
          verdict: receipt.verdict,
        });
      }
    } catch {
      // ignore malformed receipt during synthesis
    }
  }
  return items;
}

export function buildCheckpointFromContext({
  contract = null,
  repoDir = null,
  existingCheckpoint = null,
  owner = null,
  branch = null,
  stage = null,
  remainingBudget = null,
  nextStep = null,
  filesToRead = null,
  receipts = null,
} = {}) {
  const git = probeGitState(repoDir);
  const existing = existingCheckpoint && validateCheckpoint(existingCheckpoint).valid &&
    (!contract || matchesCheckpointTask(existingCheckpoint.goal_intent, contract)) ? existingCheckpoint : {};

  const contractAuthority = contract
    ? typeof contract.authority === 'string'
      ? contract.authority
      : contract.endpoint || 'implement-and-verify'
    : existing.non_goals_authority?.authority || 'implement-and-verify';

  const derivedOwner =
    owner ||
    existing.ownership?.owner ||
    (isNonEmptyString(contract?.owner) ? contract.owner.trim() : null) ||
    (isNonEmptyString(contract?.authority?.owner) ? contract.authority.owner.trim() : null) ||
    'worker-1';

  const derivedBranch = branch || (git.isGitRepo ? git.branch : null) || existing.ownership?.branch || 'main';
  const derivedHead = (git.isGitRepo ? git.head : null) || existing.ownership?.artifact_identity || 'HEAD';

  const receiptItems = Array.isArray(receipts)
    ? receipts
    : existing.verified_state?.items && Array.isArray(existing.verified_state.items)
      ? existing.verified_state.items
      : repoDir
        ? discoverReceiptsInRepo(repoDir, contract)
        : [];

  const defaultFiles = [];
  if (Array.isArray(contract?.scope?.allowed_paths)) {
    for (const p of contract.scope.allowed_paths) {
      // Glob scopes such as "**" name no file a resumed worker can read.
      if (isNonEmptyString(p) && !/[*?[]/.test(p) && !defaultFiles.includes(p)) defaultFiles.push(p);
    }
  }
  if (repoDir && fs.existsSync(path.join(path.resolve(repoDir), '.stackpowers', 'contract.json'))) {
    if (!defaultFiles.includes('.stackpowers/contract.json')) defaultFiles.push('.stackpowers/contract.json');
  }
  if (defaultFiles.length === 0) defaultFiles.push('.stackpowers/contract.json');

  const resolvedFilesToRead =
    Array.isArray(filesToRead) && filesToRead.length > 0
      ? filesToRead
      : Array.isArray(existing.files_to_read) && existing.files_to_read.length > 0
        ? existing.files_to_read
        : defaultFiles;

  const pickValidBudget = (val) => {
    if (isNonEmptyString(val)) return val.trim();
    if (isPlainObject(val)) return val;
    return null;
  };
  const derivedRemainingBudget =
    pickValidBudget(remainingBudget) ??
    pickValidBudget(existing.budget_next_step?.remaining_budget) ??
    pickValidBudget(contract?.budget) ??
    'unspecified';

  const goalIntent = {
    goal: contract?.goal || existing.goal_intent?.goal || 'Execute authorized task contract',
    original_intent: contract?.intent || existing.goal_intent?.original_intent || 'Complete authorized task',
    contract_revision: contract?.revision ?? existing.goal_intent?.contract_revision ?? 1,
  };
  const taskId = contract ? contract.task_id : existing.goal_intent?.task_id;
  if (taskId !== undefined) goalIntent.task_id = taskId;
  if (contract?.id || existing.goal_intent?.contract_id) {
    goalIntent.contract_id = contract?.id || existing.goal_intent?.contract_id;
  }

  return {
    goal_intent: goalIntent,
    non_goals_authority: {
      non_goals: Array.isArray(contract?.non_goals) ? contract.non_goals : existing.non_goals_authority?.non_goals || [],
      invariants: Array.isArray(contract?.invariants) ? contract.invariants : existing.non_goals_authority?.invariants || [],
      authority: contractAuthority,
    },
    ownership: {
      owner: derivedOwner,
      branch: derivedBranch,
      worktree: existing.ownership?.worktree ?? null,
      artifact_identity: derivedHead,
    },
    implementation_status: {
      implemented: existing.implementation_status?.implemented || [],
      not_implemented: existing.implementation_status?.not_implemented || [],
      stage: normalizeStageInput(stage) || normalizeStageInput(existing.implementation_status?.stage) || 'proposed',
    },
    verified_state: {
      items: receiptItems,
    },
    decisions: Array.isArray(existing.decisions) ? existing.decisions : [],
    rejected_hypotheses: Array.isArray(existing.rejected_hypotheses) ? existing.rejected_hypotheses : [],
    open_blockers: {
      findings: existing.open_blockers?.findings || [],
      blockers: existing.open_blockers?.blockers || [],
      waiting_events: existing.open_blockers?.waiting_events || [],
    },
    budget_next_step: {
      remaining_budget: derivedRemainingBudget,
      authorized_next_step:
        nextStep || existing.budget_next_step?.authorized_next_step || 'Execute authorized contract slice',
    },
    files_to_read: resolvedFilesToRead,
  };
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

function readCheckpointRaw(resolvedPath) {
  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === '.md' || (ext !== '.json' && !raw.trim().startsWith('{'))) {
    return parseCheckpointMarkdown(raw);
  }
  return parseHandoffJson(raw);
}

export function resolveCheckpointPath(filePath, repoDir = null) {
  const base = repoDir ? path.resolve(repoDir) : process.cwd();
  if (!filePath) {
    return path.join(base, '.stackpowers', 'checkpoint.json');
  }
  if (path.isAbsolute(filePath)) return path.resolve(filePath);
  const fromCwd = path.resolve(filePath);
  if (repoDir) {
    const fromRepo = path.resolve(base, filePath);
    if (fs.existsSync(fromRepo)) return fromRepo;
    if (fs.existsSync(fromCwd)) return fromCwd;
    return fromRepo;
  }
  return fromCwd;
}

export function saveCheckpoint({
  filePath = null,
  inputCheckpoint = null,
  inputPath = null,
  contract = null,
  repoDir = null,
  mdOutPath = null,
  owner = null,
  branch = null,
  stage = null,
  nextStep = null,
  dryRun = false,
} = {}) {
  const outAbs = filePath
    ? !path.isAbsolute(filePath) && repoDir
      ? path.resolve(repoDir, filePath)
      : path.resolve(filePath)
    : path.join(repoDir ? path.resolve(repoDir) : process.cwd(), '.stackpowers', 'checkpoint.json');

  const resolvedMdOut = mdOutPath ? path.resolve(repoDir || process.cwd(), mdOutPath) : null;
  const refuse = (file, errors = []) => {
    const error = 'Checkpoint invalid or not bound to this task. Preserve it and use a new --file after review.';
    return {
      ok: false, valid: false, saved: false, exitCode: 1, file, error,
      errors: errors.length ? errors : [{ code: 'E08_TASK_BINDING_DRIFT', message: error }],
    };
  };
  const destinations = [];
  for (const filePath of [outAbs, resolvedMdOut]) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    const loaded = loadCheckpoint({ filePath });
    if (!loaded.valid) return refuse(filePath, loaded.errors);
    destinations.push(loaded);
  }

  let checkpoint = null;
  if (inputCheckpoint) {
    checkpoint = structuredClone(inputCheckpoint);
  } else if (inputPath) {
    const inAbs = resolveCheckpointPath(inputPath, repoDir);
    if (!fs.existsSync(inAbs)) {
      return {
        ok: false,
        valid: false,
        saved: false,
        exitCode: 2,
        file: outAbs,
        error: `Input checkpoint file not found: ${inputPath}`,
        errors: [{ code: 'E08_INPUT_NOT_FOUND', message: `Input checkpoint file not found: ${inputPath}` }],
      };
    }
    checkpoint = readCheckpointRaw(inAbs);
  } else if (contract || destinations.length) {
    checkpoint = buildCheckpointFromContext({
      contract,
      repoDir,
      existingCheckpoint: destinations[0]?.checkpoint,
      owner,
      branch,
      stage,
      nextStep,
    });
  } else {
    return {
      ok: false,
      valid: false,
      saved: false,
      exitCode: 2,
      file: outAbs,
      error: 'checkpoint save requires --in <path> or --contract <path>',
      errors: [{ code: 'E08_MISSING_SOURCE', message: 'checkpoint save requires --in <path> or --contract <path>' }],
    };
  }

  if (inputCheckpoint || inputPath) {
    const git = probeGitState(repoDir);
    if (isPlainObject(checkpoint.ownership)) {
      if (owner) checkpoint.ownership.owner = owner;
      if (branch) checkpoint.ownership.branch = branch;
      if (git.isGitRepo && (!checkpoint.ownership.artifact_identity || checkpoint.ownership.artifact_identity === 'HEAD')) {
        checkpoint.ownership.artifact_identity = git.head;
      }
    }
    if (stage && isPlainObject(checkpoint.implementation_status)) {
      checkpoint.implementation_status.stage = normalizeStageInput(stage);
    }
    if (nextStep && isPlainObject(checkpoint.budget_next_step)) {
      checkpoint.budget_next_step.authorized_next_step = nextStep;
    }
  }

  const validation = validateCheckpoint(checkpoint);
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      saved: false,
      exitCode: 1,
      file: outAbs,
      checkpoint,
      errors: validation.errors,
    };
  }

  // An import must agree with both the declared contract and every destination,
  // including when --in omits --contract and is just converting file formats.
  const goal = checkpoint.goal_intent;
  const binding = contract ?? {
    id: goal.contract_id, revision: goal.contract_revision, task_id: goal.task_id, intent: goal.original_intent,
  };
  if (contract && (inputCheckpoint || inputPath || contract.intent_digest !== undefined) &&
      !matchesCheckpointTask(goal, contract)) return refuse(outAbs);
  for (const previous of destinations) {
    if (!matchesCheckpointTask(previous.checkpoint.goal_intent, binding)) return refuse(previous.file);
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    if (outAbs.toLowerCase().endsWith('.md')) {
      fs.writeFileSync(outAbs, serializeCheckpointMarkdown(checkpoint), 'utf8');
    } else {
      fs.writeFileSync(outAbs, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
    }
    if (resolvedMdOut) {
      fs.mkdirSync(path.dirname(resolvedMdOut), { recursive: true });
      fs.writeFileSync(resolvedMdOut, serializeCheckpointMarkdown(checkpoint), 'utf8');
    }
  }

  return {
    ok: true,
    valid: true,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: [outAbs, ...(resolvedMdOut ? [resolvedMdOut] : [])] } : {}),
    exitCode: 0,
    file: outAbs,
    ...(resolvedMdOut ? { md_file: resolvedMdOut } : {}),
    checkpoint,
    errors: [],
  };
}

export function loadCheckpoint({ filePath = null, repoDir = null } = {}) {
  const resolved = resolveCheckpointPath(filePath, repoDir);
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      file: resolved,
      checkpoint: null,
      error: `Checkpoint file not found: ${resolved}`,
      errors: [{ code: 'E08_FILE_NOT_FOUND', message: `Checkpoint file not found: ${resolved}` }],
    };
  }

  let checkpoint;
  try {
    checkpoint = readCheckpointRaw(resolved);
  } catch (err) {
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      file: resolved,
      checkpoint: null,
      error: `Malformed checkpoint file: ${err.message}`,
      errors: [{ code: 'E08_MALFORMED', message: `Malformed checkpoint file: ${err.message}` }],
    };
  }

  const validation = validateCheckpoint(checkpoint);
  return {
    ok: validation.valid,
    valid: validation.valid,
    exitCode: validation.valid ? 0 : 1,
    file: resolved,
    checkpoint,
    errors: validation.errors,
  };
}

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
