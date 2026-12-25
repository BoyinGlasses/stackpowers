import { REQUIRED_CHECKPOINT_FIELDS, isPlainObject } from './validate.mjs';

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
