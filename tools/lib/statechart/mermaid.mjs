export const escapeRe = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function stateHasAnnotationTag(mermaidText, stateId, tagRe) {
  const esc = escapeRe(stateId);
  const idTokenRe = new RegExp(`\\b${esc}\\b`);
  if (!idTokenRe.test(mermaidText)) return { idPresent: false, tagged: false };
  const stripId = (line) => line.replace(new RegExp(`\\b${esc}\\b`, 'g'), ' ');
  let inMatchingNote = false;
  for (const rawLine of String(mermaidText).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^note\s+(?:right|left|over)\s+of\b/i.test(trimmed)) {
      inMatchingNote = idTokenRe.test(trimmed);
      continue;
    }
    if (/^end\s+note\b/i.test(trimmed)) {
      inMatchingNote = false;
      continue;
    }
    if (inMatchingNote) {
      if (tagRe.test(stripId(trimmed))) return { idPresent: true, tagged: true };
      continue;
    }
    if (!idTokenRe.test(trimmed) || (/-->/.test(trimmed) && !/^state\b/i.test(trimmed))) continue;
    if (tagRe.test(stripId(trimmed))) return { idPresent: true, tagged: true };
  }
  return { idPresent: true, tagged: false };
}

export function findUndisclosedProofHoles(mermaidText, proofHoles) {
  const undisclosed = [];
  for (const hole of proofHoles) {
    if (hole.startsWith('axiom:')) {
      const axName = hole.slice('axiom:'.length);
      if (!new RegExp(`\\b${escapeRe(axName)}\\b`).test(mermaidText) || !/\b(?:UNPROVED|axiom)\b/i.test(mermaidText)) {
        undisclosed.push(hole);
      }
    } else if (hole.startsWith('state:')) {
      const [, stId] = hole.split(':');
      const { tagged } = stateHasAnnotationTag(mermaidText, stId, /\b(?:UNPROVED|UNPROVED_SORRY|sorry|admit)\b/i);
      const inNote = new RegExp(`UNPROVED_PROOF_HOLES[\\s\\S]*?\\b${escapeRe(stId)}\\b`, 'i').test(mermaidText);
      if (!tagged && !inNote) undisclosed.push(hole);
    } else if (!new RegExp(`\\b(?:UNPROVED_PROOF_HOLES|${escapeRe(hole)})\\b`, 'i').test(mermaidText)) {
      undisclosed.push(hole);
    }
  }
  return undisclosed;
}

export function compileBoundedMermaidStatechart(boundedModel, bfsResult = null) {
  const lines = ['stateDiagram-v2'];
  const actors = Array.isArray(boundedModel?.actors) ? boundedModel.actors : [];
  for (const actor of actors) {
    lines.push(`  state ${actor.id} {`);
    if (actor.initial) lines.push(`    [*] --> ${actor.initial}`);
    for (const t of actor.transitions || []) {
      const label = t.guard ? `${t.event} [${t.guard}]` : t.event;
      lines.push(`    ${t.from} --> ${t.to} : ${label}`);
    }
    lines.push('  }');
  }
  if (bfsResult?.violated_invariant) {
    lines.push(`  note right of ${actors[0]?.id || '[*]'}`);
    lines.push(`    INVARIANT_VIOLATION: ${bfsResult.violated_invariant}`);
    lines.push('  end note');
  }
  return lines.join('\n');
}

export function compileMermaidStatechart(model, analysis = { deadlocks: [] }) {
  if (Array.isArray(model?.actors) && model.actors.length > 0 && !Array.isArray(model?.states)) {
    return compileBoundedMermaidStatechart(model, analysis);
  }
  const lines = ['stateDiagram-v2'];
  if (model.initial) lines.push(`  [*] --> ${model.initial}`);
  const deadlockSet = new Set(analysis?.deadlocks || []);
  for (const s of model.states || []) {
    const tags = [];
    if (s.invariant_violation) tags.push('INVARIANT_VIOLATION');
    if (deadlockSet.has(s.id)) tags.push('DEADLOCK');
    if (s.unproved_hole) tags.push('UNPROVED_SORRY');
    const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    if (s.label !== s.id || suffix) lines.push(`  state "${s.label}${suffix}" as ${s.id}`);
  }
  for (const t of model.transitions || []) lines.push(`  ${t.from} --> ${t.to} : ${t.event}`);
  for (const s of model.states || []) if (s.terminal) lines.push(`  ${s.id} --> [*]`);
  if ((model.proof_holes || []).length > 0) {
    lines.push(`  note right of ${model.initial || model.states[0]?.id || '[*]'}`);
    lines.push(`    UNPROVED_PROOF_HOLES: ${model.proof_holes.join(', ')}`);
    lines.push('  end note');
  }
  return lines.join('\n');
}

export function verifyMermaidDiagram(text, parsedModel, analysis) {
  const violations = [];
  for (const badId of analysis.invariantViolations) {
    const { idPresent, tagged } = stateHasAnnotationTag(text, badId, /\b(?:INVARIANT_VIOLATION|VIOLATION|UNSAFE|ERROR|INVALID)\b/i);
    if (!idPresent || !tagged) {
      violations.push({
        code: 'HIDDEN_INVARIANT_VIOLATION',
        state: badId,
        message: `Mermaid diagram hides or fails to flag invariant-violating state "${badId}"`,
      });
    }
  }
  for (const dlId of analysis.deadlocks) {
    const { idPresent, tagged } = stateHasAnnotationTag(text, dlId, /\bDEADLOCK\b/i);
    if (!idPresent || !tagged) {
      violations.push({
        code: 'HIDDEN_DEADLOCK_STATE',
        state: dlId,
        message: `Mermaid diagram hides or fails to flag reachable non-terminal deadlock state "${dlId}"`,
      });
    }
  }
  if (parsedModel.proof_holes.length > 0) {
    const hiddenHoles = findUndisclosedProofHoles(text, parsedModel.proof_holes);
    if (hiddenHoles.length > 0) {
      violations.push({
        code: 'HIDDEN_PROOF_HOLE',
        holes: hiddenHoles,
        message: `Mermaid diagram conceals unproved proof holes [${hiddenHoles.join(', ')}]`,
      });
    }
  }
  for (const t of parsedModel.transitions) {
    if (!new RegExp(`\\b${escapeRe(t.from)}\\s*-->\\s*${escapeRe(t.to)}\\b`).test(text)) {
      violations.push({
        code: 'MISSING_TRANSITION_EDGE',
        transition: `${t.from} --> ${t.to}`,
        message: `Mermaid diagram omits model transition "${t.from} --> ${t.to} (${t.event})"`,
      });
    }
  }
  return violations;
}
