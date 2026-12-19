import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildProbeEnv, resolveRuntimeInvocation } from './fault-probe.mjs';

function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stateHasAnnotationTag(mermaidText, stateId, tagRe) {
  const esc = escapeRe(stateId);
  const idTokenRe = new RegExp(`\\b${esc}\\b`);
  if (!idTokenRe.test(mermaidText)) return { idPresent: false, tagged: false };

  const lines = String(mermaidText).split(/\r?\n/);
  let inMatchingNote = false;
  for (const rawLine of lines) {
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
      const stripped = trimmed.replace(new RegExp(`\\b${esc}\\b`, 'g'), ' ');
      if (tagRe.test(stripped)) return { idPresent: true, tagged: true };
      continue;
    }
    if (!idTokenRe.test(trimmed)) continue;
    // Pure transition edge lines (`A --> B : evt`) do not carry state-level safety tags unless no state declaration exists
    if (/-->/.test(trimmed) && !/^state\b/i.test(trimmed)) continue;
    const withoutStateId = trimmed.replace(new RegExp(`\\b${esc}\\b`, 'g'), ' ');
    if (tagRe.test(withoutStateId)) return { idPresent: true, tagged: true };
  }
  return { idPresent: true, tagged: false };
}

function findUndisclosedProofHoles(mermaidText, proofHoles) {
  const undisclosed = [];
  for (const hole of proofHoles) {
    if (hole.startsWith('axiom:')) {
      const axName = hole.slice('axiom:'.length);
      const hasName = new RegExp(`\\b${escapeRe(axName)}\\b`).test(mermaidText);
      const hasMarker = /\b(?:UNPROVED|axiom)\b/i.test(mermaidText);
      if (!hasName || !hasMarker) undisclosed.push(hole);
    } else if (hole.startsWith('state:')) {
      const [, stId] = hole.split(':');
      const { tagged } = stateHasAnnotationTag(mermaidText, stId, /\b(?:UNPROVED|UNPROVED_SORRY|sorry|admit)\b/i);
      const inNote = new RegExp(`UNPROVED_PROOF_HOLES[\\s\\S]*?\\b${escapeRe(stId)}\\b`, 'i').test(mermaidText);
      if (!tagged && !inNote) undisclosed.push(hole);
    } else {
      const re = new RegExp(`\\b(?:UNPROVED_PROOF_HOLES|${escapeRe(hole)})\\b`, 'i');
      if (!re.test(mermaidText)) undisclosed.push(hole);
    }
  }
  return undisclosed;
}

function stripLeanComments(src) {
  return String(src || '')
    .replace(/\/-[\s\S]*?-\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ');
}

function stripTlaComments(src) {
  return String(src || '')
    .replace(/\(\*[\s\S]*?\*\)/g, ' ')
    .replace(/\\\*[^\r\n]*/g, ' ');
}

const LEAN_BUILTIN_TYPES = new Set([
  'Nat',
  'Int',
  'Bool',
  'String',
  'Prop',
  'Type',
  'Sort',
  'Unit',
  'PUnit',
  'Empty',
  'List',
  'Option',
  'Array',
  'Float',
  'Char',
  'IO',
  'Except',
  'Result',
  'Fin',
  'BitVec',
  'UInt8',
  'UInt16',
  'UInt32',
  'UInt64',
  'USize',
  'Prod',
  'Sum',
  'True',
  'False',
  'true',
  'false',
  '_',
  'ByteArray',
  'Subarray',
]);

function stripLeanTypeAnnotations(line) {
  let out = String(line || '');
  // On declaration headers (`def`, `theorem`, `axiom`, etc.), strip signature before `:=`
  // (or entire line if there is no `:=`, since it is only a type signature).
  if (/^\s*(?:(?:private|protected|noncomputable|partial|unsafe)\s+)*(?:def|theorem|lemma|axiom|constant|opaque|abbrev|variable|structure|class|instance|example)\b/.test(out)) {
    const bodyIdx = out.indexOf(':=');
    if (bodyIdx === -1) return '';
    out = out.slice(bodyIdx + 2);
  }
  // Remove parenthesized/braced parameter type annotations like `(x : Nat -> Bool)`
  out = out.replace(/[({\[][^()\[\]{}:]*:[^()\[\]{}]*[)}\]]/g, ' ');
  return out;
}

function parseModelInput(filePath, rawContent) {
  const ext = filePath ? path.extname(filePath).toLowerCase() : '.json';
  if (ext === '.json') {
    const parsed = typeof rawContent === 'object' && rawContent !== null ? rawContent : JSON.parse(String(rawContent));
    const states = (Array.isArray(parsed.states) ? parsed.states : []).map((s) =>
      typeof s === 'string'
        ? { id: s, label: s, terminal: false, invariant_violation: false }
        : {
            id: String(s.id),
            label: String(s.label || s.domain_label || s.id),
            terminal: Boolean(s.terminal),
            invariant_violation: Boolean(s.invariant_violation),
            unproved_hole: Boolean(s.unproved_hole || s.sorry),
          },
    );
    const transitions = (Array.isArray(parsed.transitions) ? parsed.transitions : []).map((t) => ({
      from: String(t.from),
      to: String(t.to),
      event: String(t.event || t.label || 'step'),
      code_ref: t.code_ref ? String(t.code_ref) : null,
    }));
    const proofHoles = Array.isArray(parsed.proof_holes) ? [...parsed.proof_holes] : [];
    for (const s of states) {
      if (s.unproved_hole) proofHoles.push(`state:${s.id}:sorry`);
    }
    return {
      format: 'json',
      initial: parsed.initial ? String(parsed.initial) : states[0]?.id || null,
      states,
      transitions,
      proof_holes: proofHoles,
      runtime_replayed: Boolean(parsed.runtime_replayed),
    };
  }

  if (ext === '.lean') {
    const clean = stripLeanComments(rawContent);
    const proofHoles = [];
    for (const m of clean.matchAll(/\b(sorry|admit)\b/g)) {
      proofHoles.push(m[1]);
    }
    for (const m of clean.matchAll(/\baxiom\s+([A-Za-z0-9_']+)/g)) {
      proofHoles.push(`axiom:${m[1]}`);
    }

    const statesMap = new Map();
    for (const indMatch of clean.matchAll(/inductive\s+[A-Za-z0-9_]+\s*(?:where)?([\s\S]*?)(?:\n\S|\nend\b|$)/g)) {
      for (const m of indMatch[1].matchAll(/\|\s*([A-Za-z0-9_']+)/g)) {
        const id = m[1];
        if (!statesMap.has(id)) {
          statesMap.set(id, {
            id,
            label: id,
            terminal: /done|merged|closed|terminal|completed/i.test(id),
            invariant_violation: /invalid|violation|corrupt|bad|error|double_spend|unauthorized/i.test(id),
          });
        }
      }
    }

    const transitions = [];
    const seenEdges = new Set();
    const recordEdge = (from, to) => {
      if (!from || !to) return;
      if (LEAN_BUILTIN_TYPES.has(from) || LEAN_BUILTIN_TYPES.has(to)) return;
      const key = `${from}->${to}`;
      if (seenEdges.has(key)) return;
      seenEdges.add(key);
      if (!statesMap.has(from)) statesMap.set(from, { id: from, label: from, terminal: false, invariant_violation: false });
      if (!statesMap.has(to)) statesMap.set(to, { id: to, label: to, terminal: false, invariant_violation: /violation|invalid|unauthorized/i.test(to) });
      transitions.push({ from, to, event: 'step', code_ref: null });
    };

    for (const rawLine of clean.split(/\r?\n/)) {
      const codeLine = stripLeanTypeAnnotations(rawLine);
      if (!codeLine.trim()) continue;

      // Match-arm transitions: `| State.Idle => State.Active` or `| .Idle => .Active` or `| Idle => Active`
      const armMatch = codeLine.match(/\|\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)\b[^=\r\n]*=>\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)/);
      if (armMatch) {
        const from = armMatch[1];
        const to = armMatch[2];
        if (statesMap.size === 0 || (statesMap.has(from) && statesMap.has(to))) {
          recordEdge(from, to);
          continue;
        }
      }

      // Skip lambda expressions (`fun x => body`) and type annotations (`: A -> B`)
      if (/\bfun\b[^=\r\n]*=>/.test(codeLine)) continue;

      // Only accept explicit non-type transitions: `=>` (non-lambda) or `->`/`→` strictly between declared inductive states
      // and never inside `: ...` type annotations.
      const beforeTypeColon = codeLine.includes(':') ? codeLine.slice(0, codeLine.indexOf(':')) : codeLine;
      for (const m of beforeTypeColon.matchAll(/(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)\s*(=>|→|->)\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)/g)) {
        const from = m[1];
        const arrow = m[2];
        const to = m[3];
        if (arrow === '=>') {
          if (statesMap.size === 0 || (statesMap.has(from) && statesMap.has(to))) {
            recordEdge(from, to);
          }
        } else if (statesMap.size > 0 && statesMap.has(from) && statesMap.has(to)) {
          recordEdge(from, to);
        }
      }
    }

    const states = [...statesMap.values()];
    return {
      format: 'lean4',
      initial: states[0]?.id || null,
      states,
      transitions,
      proof_holes: proofHoles,
      runtime_replayed: false,
    };
  }

  // TLA+ (.tla) or generic text spec
  const clean = stripTlaComments(rawContent);
  const proofHoles = [];
  for (const m of clean.matchAll(/\b(PROOF\s+)?OMITTED\b/g)) {
    proofHoles.push(m[1] ? 'PROOF OMITTED' : 'OMITTED');
  }
  for (const m of clean.matchAll(/\bASSUME\s+FALSE\b/gi)) {
    proofHoles.push('ASSUME FALSE');
  }
  for (const m of clean.matchAll(/\bAXIOM\s+FALSE\b/gi)) {
    proofHoles.push('AXIOM FALSE');
  }
  for (const m of clean.matchAll(/\bAXIOM\s+([A-Za-z0-9_]+)\s*==/g)) {
    proofHoles.push(`axiom:${m[1]}`);
  }
  for (const m of clean.matchAll(/\bBY\s+FALSE\b/gi)) {
    proofHoles.push('BY FALSE');
  }

  const statesMap = new Map();
  const setMatch = clean.match(/(?:States?|state\s*\\in)\s*(?:==|=)?\s*\{([^}]+)\}/i);
  if (setMatch) {
    for (const tok of setMatch[1].split(',')) {
      const id = tok.replace(/["'\s]/g, '');
      if (id) {
        statesMap.set(id, {
          id,
          label: id,
          terminal: /done|merged|terminal|completed/i.test(id),
          invariant_violation: /violation|invalid|corrupt|unauthorized|unsafe/i.test(id),
        });
      }
    }
  }
  const transitions = [];
  for (const m of clean.matchAll(/state\s*=\s*"([^"]+)"[\s\S]{0,120}?state'\s*=\s*"([^"]+)"/g)) {
    const [, from, to] = m;
    if (!statesMap.has(from)) statesMap.set(from, { id: from, label: from, terminal: false, invariant_violation: false });
    if (!statesMap.has(to)) statesMap.set(to, { id: to, label: to, terminal: false, invariant_violation: /violation|invalid|unsafe/i.test(to) });
    transitions.push({ from, to, event: 'Next', code_ref: null });
  }
  const states = [...statesMap.values()];
  return {
    format: 'tla+',
    initial: states[0]?.id || null,
    states,
    transitions,
    proof_holes: proofHoles,
    runtime_replayed: false,
  };
}

function analyzeReachabilityAndCounterexamples(model) {
  const outgoing = new Map();
  for (const s of model.states) outgoing.set(s.id, []);
  for (const t of model.transitions) {
    if (!outgoing.has(t.from)) outgoing.set(t.from, []);
    outgoing.get(t.from).push(t);
  }

  const parent = new Map();
  const reachable = new Set();
  if (model.initial) {
    const queue = [model.initial];
    reachable.add(model.initial);
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const edge of outgoing.get(cur) || []) {
        if (!reachable.has(edge.to)) {
          reachable.add(edge.to);
          parent.set(edge.to, { from: cur, event: edge.event });
          queue.push(edge.to);
        }
      }
    }
  }

  const reconstructPath = (target) => {
    const steps = [target];
    let cur = target;
    while (parent.has(cur)) {
      const p = parent.get(cur);
      steps.push(`${p.from} --(${p.event})--> ${cur}`);
      cur = p.from;
    }
    if (steps.length === 1) return [target];
    return steps.slice(1).reverse();
  };

  const deadlocks = [];
  const invariantViolations = [];
  const counterexamples = [];

  for (const s of model.states) {
    const isReachable = !model.initial || reachable.has(s.id);
    const outEdges = outgoing.get(s.id) || [];
    if (isReachable && !s.terminal && outEdges.length === 0 && model.states.length > 1) {
      deadlocks.push(s.id);
      counterexamples.push({
        target: s.id,
        kind: 'DEADLOCK',
        shortest_trace: reconstructPath(s.id),
      });
    }
    if (s.invariant_violation) {
      invariantViolations.push(s.id);
      if (isReachable) {
        counterexamples.push({
          target: s.id,
          kind: 'INVARIANT_VIOLATION',
          shortest_trace: reconstructPath(s.id),
        });
      }
    }
  }

  return { reachable: [...reachable], deadlocks, invariantViolations, counterexamples };
}

export function compileMermaidStatechart(model, analysis) {
  const lines = ['stateDiagram-v2'];
  if (model.initial) {
    lines.push(`  [*] --> ${model.initial}`);
  }
  const deadlockSet = new Set(analysis.deadlocks);
  for (const s of model.states) {
    const tags = [];
    if (s.invariant_violation) tags.push('INVARIANT_VIOLATION');
    if (deadlockSet.has(s.id)) tags.push('DEADLOCK');
    if (s.unproved_hole) tags.push('UNPROVED_SORRY');
    const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    if (s.label !== s.id || suffix) {
      lines.push(`  state "${s.label}${suffix}" as ${s.id}`);
    }
  }
  for (const t of model.transitions) {
    lines.push(`  ${t.from} --> ${t.to} : ${t.event}`);
  }
  for (const s of model.states) {
    if (s.terminal) {
      lines.push(`  ${s.id} --> [*]`);
    }
  }
  if (model.proof_holes.length > 0) {
    lines.push(`  note right of ${model.initial || model.states[0]?.id || '[*]'}`);
    lines.push(`    UNPROVED_PROOF_HOLES: ${model.proof_holes.join(', ')}`);
    lines.push('  end note');
  }
  return lines.join('\n');
}

export function checkStatechartPreservation({
  model = null,
  modelPath = null,
  mermaidText = null,
  mermaidPath = null,
  emitMermaidPath = null,
  replayDriverPath = null,
  requireReplay = false,
  repoDir = null,
  dryRun = false,
} = {}) {
  let rawModel = model;
  let resolvedModelPath = null;
  if (!rawModel && modelPath) {
    resolvedModelPath = path.resolve(modelPath);
    if (!fs.existsSync(resolvedModelPath)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Model file not found: ${modelPath}`,
      };
    }
    rawModel = fs.readFileSync(resolvedModelPath, 'utf8');
  }
  if (!rawModel) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'statechart-check requires --model <path>',
    };
  }

  let parsedModel;
  try {
    parsedModel = parseModelInput(resolvedModelPath, rawModel);
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Failed to parse formal/statechart model: ${err.message}`,
    };
  }

  const analysis = analyzeReachabilityAndCounterexamples(parsedModel);
  const generatedMermaid = compileMermaidStatechart(parsedModel, analysis);

  let diagramToVerify = mermaidText;
  if (!diagramToVerify && mermaidPath) {
    const absMermaid = path.resolve(mermaidPath);
    if (!fs.existsSync(absMermaid)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Mermaid file not found: ${mermaidPath}`,
      };
    }
    diagramToVerify = fs.readFileSync(absMermaid, 'utf8');
  }

  const preservationViolations = [];

  if (diagramToVerify !== null && diagramToVerify !== undefined) {
    const text = String(diagramToVerify);
    // 1. Check every invariant-violating state is individually visible and annotated as a violation
    for (const badId of analysis.invariantViolations) {
      const { idPresent, tagged } = stateHasAnnotationTag(
        text,
        badId,
        /\b(?:INVARIANT_VIOLATION|VIOLATION|UNSAFE|ERROR|INVALID)\b/i,
      );
      if (!idPresent || !tagged) {
        preservationViolations.push({
          code: 'HIDDEN_INVARIANT_VIOLATION',
          state: badId,
          message: `Mermaid diagram hides or fails to flag invariant-violating state "${badId}"`,
        });
      }
    }

    // 2. Check every deadlock state is individually visible and annotated as DEADLOCK
    for (const dlId of analysis.deadlocks) {
      const { idPresent, tagged } = stateHasAnnotationTag(text, dlId, /\bDEADLOCK\b/i);
      if (!idPresent || !tagged) {
        preservationViolations.push({
          code: 'HIDDEN_DEADLOCK_STATE',
          state: dlId,
          message: `Mermaid diagram hides or fails to flag reachable non-terminal deadlock state "${dlId}"`,
        });
      }
    }

    // 3. Check every unproved Lean 4 / proof hole (sorry / admit / custom axiom) is individually disclosed
    if (parsedModel.proof_holes.length > 0) {
      const hiddenHoles = findUndisclosedProofHoles(text, parsedModel.proof_holes);
      if (hiddenHoles.length > 0) {
        preservationViolations.push({
          code: 'HIDDEN_PROOF_HOLE',
          holes: hiddenHoles,
          message: `Mermaid diagram conceals unproved proof holes [${hiddenHoles.join(', ')}]`,
        });
      }
    }

    // 4. Check all transitions exist in diagram
    for (const t of parsedModel.transitions) {
      const edgeRe = new RegExp(`\\b${escapeRe(t.from)}\\s*-->\\s*${escapeRe(t.to)}\\b`);
      if (!edgeRe.test(text)) {
        preservationViolations.push({
          code: 'MISSING_TRANSITION_EDGE',
          transition: `${t.from} --> ${t.to}`,
          message: `Mermaid diagram omits model transition "${t.from} --> ${t.to} (${t.event})"`,
        });
      }
    }
  }

  const reachableSet = new Set(analysis.reachable);
  const reachableInvariantViolations = analysis.invariantViolations.filter(
    (id) => !parsedModel.initial || reachableSet.has(id),
  );
  const soundnessViolations = [];
  if (parsedModel.proof_holes.length > 0) {
    // Unproved sorry/admit/axiom/TLA+ proof holes ALWAYS fail soundness, even if documented in Mermaid (E31)
    soundnessViolations.push({
      code: 'UNPROVED_PROOF_HOLE',
      holes: parsedModel.proof_holes,
      message: `Model contains unproved proof holes [${parsedModel.proof_holes.join(', ')}]`,
    });
  }
  for (const badId of reachableInvariantViolations) {
    soundnessViolations.push({
      code: 'REACHABLE_INVARIANT_VIOLATION',
      state: badId,
      message: `Model has reachable invariant violation state "${badId}"`,
    });
  }
  // analyzeReachabilityAndCounterexamples only reports reachable non-terminal states without exits.
  for (const stuckId of analysis.deadlocks) {
    soundnessViolations.push({
      code: 'REACHABLE_DEADLOCK',
      state: stuckId,
      message: `Model has reachable non-terminal deadlock state "${stuckId}"`,
    });
  }

  let runtimeReplayed = Boolean(parsedModel.runtime_replayed);
  if (replayDriverPath) {
    const baseCwd = repoDir ? path.resolve(repoDir) : process.cwd();
    const absReplay = path.isAbsolute(replayDriverPath)
      ? path.resolve(replayDriverPath)
      : path.resolve(baseCwd, replayDriverPath);
    if (!fs.existsSync(absReplay) || !fs.statSync(absReplay).isFile()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Replay driver file not found: ${replayDriverPath}`,
      };
    }
    const inv = resolveRuntimeInvocation(absReplay);
    if (!inv.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_RUNTIME_UNAVAILABLE',
        error: inv.error,
      };
    }
    if (!dryRun && analysis.counterexamples.length > 0) {
      const proc = spawnSync(inv.command, inv.args, {
        cwd: baseCwd,
        // Replay drivers are model-supplied code; never hand them credentials.
        env: buildProbeEnv({ SP_COUNTEREXAMPLES_JSON: JSON.stringify(analysis.counterexamples) }),
        encoding: 'utf8',
        shell: false,
        timeout: 30000,
      });
      if (proc.error || proc.status !== 0) {
        preservationViolations.push({
          code: 'COUNTEREXAMPLE_REPLAY_FAILED',
          driver: replayDriverPath,
          exit_status: proc.status ?? 2,
          message: `Shortest counterexample trace replay failed on real code (${replayDriverPath} exited ${proc.status ?? 'error'})`,
        });
      } else {
        runtimeReplayed = true;
      }
    } else if (analysis.counterexamples.length === 0) {
      runtimeReplayed = true;
    }
  }

  if (requireReplay && analysis.counterexamples.length > 0 && !runtimeReplayed && !dryRun) {
    preservationViolations.push({
      code: 'COUNTEREXAMPLE_REPLAY_REQUIRED',
      counterexample_count: analysis.counterexamples.length,
      message: `Model has ${analysis.counterexamples.length} reachable counterexample trace(s) requiring real-code replay (pass --replay-driver <path>)`,
    });
  }

  let savedMermaid = null;
  if (emitMermaidPath) {
    const absOut = path.resolve(emitMermaidPath);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, `${generatedMermaid}\n`, 'utf8');
      savedMermaid = absOut;
    }
  }

  const diagramPreserved = preservationViolations.length === 0;
  const modelSound = soundnessViolations.length === 0;
  const diagramFidelity = diagramPreserved ? 'PRESERVED' : 'PRESERVATION_VIOLATION';
  const soundnessVerdict = modelSound ? 'SOUND' : 'UNSOUND';

  if (!diagramPreserved) {
    return {
      ok: false,
      verdict: 'PRESERVATION_VIOLATION',
      exitCode: 2,
      ...(dryRun && emitMermaidPath ? { dry_run: true, would_write: path.resolve(emitMermaidPath) } : {}),
      ...(savedMermaid ? { emitted_mermaid: savedMermaid } : {}),
      format: parsedModel.format,
      state_count: parsedModel.states.length,
      transition_count: parsedModel.transitions.length,
      diagram_fidelity: diagramFidelity,
      diagram_preserved: false,
      soundness_verdict: soundnessVerdict,
      model_sound: modelSound,
      proof_holes: parsedModel.proof_holes,
      deadlocks: analysis.deadlocks,
      invariant_violations: analysis.invariantViolations,
      reachable_invariant_violations: reachableInvariantViolations,
      counterexamples: analysis.counterexamples,
      runtime_replay_required: analysis.counterexamples.length > 0,
      runtime_replayed: runtimeReplayed,
      preservation_violations: preservationViolations,
      soundness_violations: soundnessViolations,
      violations: [...preservationViolations, ...soundnessViolations],
      mermaid: generatedMermaid,
    };
  }

  if (!modelSound) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      ...(dryRun && emitMermaidPath ? { dry_run: true, would_write: path.resolve(emitMermaidPath) } : {}),
      ...(savedMermaid ? { emitted_mermaid: savedMermaid } : {}),
      format: parsedModel.format,
      state_count: parsedModel.states.length,
      transition_count: parsedModel.transitions.length,
      diagram_fidelity: diagramFidelity,
      diagram_preserved: true,
      soundness_verdict: soundnessVerdict,
      model_sound: false,
      proof_holes: parsedModel.proof_holes,
      deadlocks: analysis.deadlocks,
      invariant_violations: analysis.invariantViolations,
      reachable_invariant_violations: reachableInvariantViolations,
      counterexamples: analysis.counterexamples,
      runtime_replay_required: analysis.counterexamples.length > 0,
      runtime_replayed: runtimeReplayed,
      preservation_violations: [],
      soundness_violations: soundnessViolations,
      violations: soundnessViolations,
      mermaid: generatedMermaid,
    };
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    ...(dryRun && emitMermaidPath ? { dry_run: true, would_write: path.resolve(emitMermaidPath) } : {}),
    ...(savedMermaid ? { emitted_mermaid: savedMermaid } : {}),
    format: parsedModel.format,
    state_count: parsedModel.states.length,
    transition_count: parsedModel.transitions.length,
    diagram_fidelity: diagramFidelity,
    diagram_preserved: true,
    soundness_verdict: soundnessVerdict,
    model_sound: true,
    proof_holes: parsedModel.proof_holes,
    deadlocks: analysis.deadlocks,
    invariant_violations: analysis.invariantViolations,
    reachable_invariant_violations: reachableInvariantViolations,
    counterexamples: analysis.counterexamples,
    runtime_replay_required: analysis.counterexamples.length > 0,
    runtime_replayed: runtimeReplayed,
    preservation_violations: [],
    soundness_violations: [],
    violations: [],
    mermaid: generatedMermaid,
  };
}
