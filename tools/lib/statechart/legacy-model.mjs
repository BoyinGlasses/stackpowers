import path from 'node:path';
import { compareOp, normGuard } from './expr.mjs';

const stripLeanComments = (s) => String(s || '').replace(/\/-[\s\S]*?-\//g, ' ').replace(/--[^\r\n]*/g, ' ');
const stripTlaComments = (s) => String(s || '').replace(/\(\*[\s\S]*?\*\)/g, ' ').replace(/\\\*[^\r\n]*/g, ' ');

const LEAN_BUILTIN_TYPES = new Set([
  'Nat', 'Int', 'Bool', 'String', 'Prop', 'Type', 'Sort', 'Unit', 'PUnit', 'Empty',
  'List', 'Option', 'Array', 'Float', 'Char', 'IO', 'Except', 'Result', 'Fin', 'BitVec',
  'UInt8', 'UInt16', 'UInt32', 'UInt64', 'USize', 'Prod', 'Sum', 'True', 'False', 'true',
  'false', '_', 'ByteArray', 'Subarray',
]);

function stripLeanTypeAnnotations(line) {
  let out = String(line || '');
  if (/^\s*(?:(?:private|protected|noncomputable|partial|unsafe)\s+)*(?:def|theorem|lemma|axiom|constant|opaque|abbrev|variable|structure|class|instance|example)\b/.test(out)) {
    const bodyIdx = out.indexOf(':=');
    if (bodyIdx === -1) return '';
    out = out.slice(bodyIdx + 2);
  }
  return out.replace(/[({\[][^()\[\]{}:]*:[^()\[\]{}]*[)}\]]/g, ' ');
}

function parseLiteral(raw) {
  const s = String(raw).trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const q = s.match(/^(['"])(.*)\1$/);
  return q ? q[2] : s;
}

function evalClause(clause, ctx, state) {
  const t = clause.trim();
  const cmp = t.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/);
  if (cmp) return compareOp(cmp[1] === 'state' ? state : ctx[cmp[1]], cmp[2], parseLiteral(cmp[3]));
  const neg = t.match(/^!\s*([A-Za-z_][A-Za-z0-9_.]*)$/);
  if (neg) return !ctx[neg[1]];
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(t) ? Boolean(ctx[t]) : null;
}

export function evalGuard(guard, ctx, state) {
  const g = normGuard(guard);
  if (!g) return true;
  let anyUnknown = false;
  for (const orBranch of g.split('||')) {
    let branchTrue = true;
    let branchUnknown = false;
    for (const part of orBranch.split('&&')) {
      const r = evalClause(part, ctx, state);
      if (r === false) { branchTrue = false; break; }
      if (r === null) branchUnknown = true;
    }
    if (branchTrue && !branchUnknown) return true;
    if (branchTrue && branchUnknown) anyUnknown = true;
  }
  return anyUnknown ? null : false;
}

export function checkInvariant(inv, state, ctx) {
  if (typeof inv === 'string') return evalGuard(inv, ctx, state) !== false;
  if (!inv || typeof inv !== 'object') return true;
  if (inv.state_not !== undefined && state === String(inv.state_not)) return false;
  if (inv.state_eq !== undefined && state !== String(inv.state_eq)) return false;
  if (Array.isArray(inv.state_in) && !inv.state_in.map(String).includes(state)) return false;
  if (inv.field !== undefined && inv.op) return compareOp(ctx[String(inv.field)], String(inv.op), inv.value);
  return true;
}

export function parseJsonModel(rawContent) {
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
    from: String(t.from), to: String(t.to), event: String(t.event || t.label || 'step'),
    guard: normGuard(t.guard),
    set: t.set && typeof t.set === 'object' ? { ...t.set } : null,
    code_ref: t.code_ref ? String(t.code_ref) : null,
  }));
  const proofHoles = Array.isArray(parsed.proof_holes) ? [...parsed.proof_holes] : [];
  for (const s of states) if (s.unproved_hole) proofHoles.push(`state:${s.id}:sorry`);
  const initials = Array.isArray(parsed.initials) && parsed.initials.length > 0
    ? [...new Set(parsed.initials.map(String))]
    : parsed.initial ? [String(parsed.initial)] : states[0]?.id ? [states[0].id] : [];
  const forbiddenTransitions = (Array.isArray(parsed.forbidden_transitions) ? parsed.forbidden_transitions : []).map((f) => ({
    from: String(f.from ?? '*'), to: f.to != null ? String(f.to) : null,
    event: f.event != null ? String(f.event) : null, guard: normGuard(f.guard),
    reason: f.reason ? String(f.reason) : null,
  }));
  return {
    format: 'json', initial: initials[0] || null, initials,
    initial_context: parsed.initial_context && typeof parsed.initial_context === 'object' ? { ...parsed.initial_context } : {},
    states, transitions, proof_holes: proofHoles, forbidden_transitions: forbiddenTransitions,
    traces: Array.isArray(parsed.traces) ? parsed.traces : [], runtime_replayed: Boolean(parsed.runtime_replayed),
    tla_spec: parsed.tla_spec ? String(parsed.tla_spec) : null,
    tla_cfg: parsed.tla_cfg ? String(parsed.tla_cfg) : null,
    lean_spec: parsed.lean_spec ? String(parsed.lean_spec) : null,
  };
}

export function parseLeanModel(rawContent) {
  const clean = stripLeanComments(rawContent);
  const proofHoles = [...clean.matchAll(/\b(sorry|admit)\b/g)].map((m) => m[1])
    .concat([...clean.matchAll(/\baxiom\s+([A-Za-z0-9_']+)/g)].map((m) => `axiom:${m[1]}`));
  const statesMap = new Map();
  for (const indMatch of clean.matchAll(/inductive\s+[A-Za-z0-9_]+\s*(?:where)?([\s\S]*?)(?:\n\S|\nend\b|$)/g)) {
    for (const m of indMatch[1].matchAll(/\|\s*([A-Za-z0-9_']+)/g)) {
      if (!statesMap.has(m[1])) {
        statesMap.set(m[1], {
          id: m[1], label: m[1],
          terminal: /done|merged|closed|terminal|completed/i.test(m[1]),
          invariant_violation: /invalid|violation|corrupt|bad|error|double_spend|unauthorized/i.test(m[1]),
        });
      }
    }
  }
  const transitions = [];
  const seenEdges = new Set();
  const recordEdge = (from, to) => {
    if (!from || !to || LEAN_BUILTIN_TYPES.has(from) || LEAN_BUILTIN_TYPES.has(to) || seenEdges.has(`${from}->${to}`)) return;
    seenEdges.add(`${from}->${to}`);
    if (!statesMap.has(from)) statesMap.set(from, { id: from, label: from, terminal: false, invariant_violation: false });
    if (!statesMap.has(to)) statesMap.set(to, { id: to, label: to, terminal: false, invariant_violation: /violation|invalid|unauthorized/i.test(to) });
    transitions.push({ from, to, event: 'step', guard: null, set: null, code_ref: null });
  };
  for (const rawLine of clean.split(/\r?\n/)) {
    const codeLine = stripLeanTypeAnnotations(rawLine);
    if (!codeLine.trim()) continue;
    const arm = codeLine.match(/\|\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)\b[^=\r\n]*=>\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)/);
    if (arm && (statesMap.size === 0 || (statesMap.has(arm[1]) && statesMap.has(arm[2])))) {
      recordEdge(arm[1], arm[2]);
      continue;
    }
    if (/\bfun\b[^=\r\n]*=>/.test(codeLine)) continue;
    const beforeColon = codeLine.includes(':') ? codeLine.slice(0, codeLine.indexOf(':')) : codeLine;
    for (const m of beforeColon.matchAll(/(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)\s*(=>|→|->)\s*(?:[A-Za-z0-9_']*\.)?([A-Za-z][A-Za-z0-9_']*)/g)) {
      if (m[2] === '=>' ? (statesMap.size === 0 || (statesMap.has(m[1]) && statesMap.has(m[3]))) : (statesMap.size > 0 && statesMap.has(m[1]) && statesMap.has(m[3]))) {
        recordEdge(m[1], m[3]);
      }
    }
  }
  const states = [...statesMap.values()];
  const initial = states[0]?.id || null;
  return {
    format: 'lean4', initial, initials: initial ? [initial] : [], initial_context: {},
    states, transitions, proof_holes: proofHoles, forbidden_transitions: [], traces: [], runtime_replayed: false,
  };
}

export function parseTlaModel(rawContent) {
  const clean = stripTlaComments(rawContent);
  const proofHoles = [
    ...[...clean.matchAll(/\b(PROOF\s+)?OMITTED\b/g)].map((m) => (m[1] ? 'PROOF OMITTED' : 'OMITTED')),
    ...[...clean.matchAll(/\bASSUME\s+FALSE\b/gi)].map(() => 'ASSUME FALSE'),
    ...[...clean.matchAll(/\bAXIOM\s+FALSE\b/gi)].map(() => 'AXIOM FALSE'),
    ...[...clean.matchAll(/\bAXIOM\s+([A-Za-z0-9_]+)\s*==/g)].map((m) => `axiom:${m[1]}`),
    ...[...clean.matchAll(/\bBY\s+FALSE\b/gi)].map(() => 'BY FALSE'),
  ];
  const statesMap = new Map();
  const setMatch = clean.match(/(?:States?|state\s*\\in)\s*(?:==|=)?\s*\{([^}]+)\}/i);
  if (setMatch) {
    for (const tok of setMatch[1].split(',')) {
      const id = tok.replace(/["'\s]/g, '');
      if (id) statesMap.set(id, { id, label: id, terminal: /done|merged|terminal|completed/i.test(id), invariant_violation: /violation|invalid|corrupt|unauthorized|unsafe/i.test(id) });
    }
  }
  const transitions = [];
  for (const m of clean.matchAll(/state\s*=\s*"([^"]+)"[\s\S]{0,120}?state'\s*=\s*"([^"]+)"/g)) {
    const [, from, to] = m;
    if (!statesMap.has(from)) statesMap.set(from, { id: from, label: from, terminal: false, invariant_violation: false });
    if (!statesMap.has(to)) statesMap.set(to, { id: to, label: to, terminal: false, invariant_violation: /violation|invalid|unsafe/i.test(to) });
    transitions.push({ from, to, event: 'Next', guard: null, set: null, code_ref: null });
  }
  const states = [...statesMap.values()];
  const initial = states[0]?.id || null;
  return {
    format: 'tla+', initial, initials: initial ? [initial] : [], initial_context: {},
    states, transitions, proof_holes: proofHoles, forbidden_transitions: [], traces: [], runtime_replayed: false,
  };
}

export function parseModelInput(filePath, rawContent) {
  const ext = filePath ? path.extname(filePath).toLowerCase() : '.json';
  if (ext === '.json') return parseJsonModel(rawContent);
  if (ext === '.lean') return parseLeanModel(rawContent);
  return parseTlaModel(rawContent);
}

export function findNondeterministicGuards(transitions) {
  const byPair = new Map();
  for (const t of transitions) {
    const key = `${t.from}\0${t.event}`;
    if (!byPair.has(key)) byPair.set(key, []);
    byPair.get(key).push(t);
  }
  const conflicts = [];
  for (const edges of byPair.values()) {
    const distinctTargets = [...new Set(edges.map((e) => e.to))];
    if (edges.length < 2 || distinctTargets.length < 2) continue;
    const unguarded = edges.filter((e) => !e.guard);
    const guardTargets = new Map();
    let duplicateGuard = null;
    for (const e of edges) {
      if (!e.guard) continue;
      if (!guardTargets.has(e.guard)) guardTargets.set(e.guard, new Set());
      guardTargets.get(e.guard).add(e.to);
      if (guardTargets.get(e.guard).size > 1) duplicateGuard = e.guard;
    }
    const reason =
      unguarded.length >= 2 && new Set(unguarded.map((e) => e.to)).size > 1 ? 'multiple_unguarded_targets'
      : unguarded.length >= 1 && edges.some((e) => e.guard && e.to !== unguarded[0].to) ? 'unguarded_overlaps_guarded'
      : duplicateGuard ? `duplicate_guard:${duplicateGuard}` : null;
    if (reason) {
      conflicts.push({
        code: 'NONDETERMINISTIC_GUARD', from: edges[0].from, event: edges[0].event,
        targets: distinctTargets, guards: edges.map((e) => e.guard), reason,
        message: `Nondeterministic transition (${edges[0].from}, ${edges[0].event}) -> [${distinctTargets.join(', ')}] (${reason})`,
      });
    }
  }
  return conflicts;
}

export function findForbiddenTransitionViolations(model, reachableSet) {
  const violations = [];
  for (const rule of model.forbidden_transitions || []) {
    for (const t of model.transitions) {
      const match =
        (rule.from === '*' || rule.from === t.from) &&
        (!rule.to || rule.to === '*' || rule.to === t.to) &&
        (!rule.event || rule.event === '*' || rule.event === t.event) &&
        (rule.guard == null || rule.guard === t.guard);
      if (match) {
        violations.push({
          code: 'FORBIDDEN_TRANSITION', from: t.from, event: t.event, to: t.to,
          reachable: !model.initial || reachableSet.has(t.from),
          reason: rule.reason || 'Disallowed transition present in model',
          message: `Forbidden transition allowed: ${t.from} --(${t.event})--> ${t.to}${rule.reason ? ` (${rule.reason})` : ''}`,
        });
      }
    }
  }
  return violations;
}

function replayTraces(model, outgoing) {
  const traceResults = [];
  const traceViolations = [];
  for (let idx = 0; idx < (model.traces || []).length; idx++) {
    const tr = model.traces[idx];
    const name = tr.name ? String(tr.name) : `trace-${idx + 1}`;
    let cur = tr.initial ? String(tr.initial) : model.initial;
    const ctx = { ...(model.initial_context || {}), ...(tr.context && typeof tr.context === 'object' ? tr.context : {}) };
    const invariants = Array.isArray(tr.invariants) ? tr.invariants : [];
    const events = Array.isArray(tr.events) ? tr.events : [];
    const failures = [];
    const pushFail = (v) => { failures.push(v); traceViolations.push(v); };
    const checkAll = (step, eventName) => {
      for (const inv of invariants) {
        if (!checkInvariant(inv, cur, ctx)) {
          pushFail({
            code: 'TRACE_INVARIANT_VIOLATION', trace: name, step, state: cur, event: eventName, invariant: inv,
            context: { ...ctx }, message: `Trace "${name}" violated invariant at step ${step} (state="${cur}")`,
          });
        }
      }
    };
    checkAll(0, null);
    let stepsRun = 0;
    for (let i = 0; i < events.length; i++) {
      const item = events[i];
      const evName = typeof item === 'string' ? item : String(item.event);
      if (item && typeof item === 'object' && item.context && typeof item.context === 'object') Object.assign(ctx, item.context);
      const candidates = (outgoing.get(cur) || []).filter((e) => e.event === evName && evalGuard(e.guard, ctx, cur) !== false);
      if (candidates.length !== 1) {
        const targets = [...new Set(candidates.map((c) => c.to))];
        pushFail(candidates.length === 0
          ? { code: 'TRACE_TRANSITION_BLOCKED', trace: name, step: i + 1, from: cur, event: evName, message: `Trace "${name}" blocked at step ${i + 1}: no enabled transition (${cur}, ${evName})` }
          : { code: 'TRACE_NONDETERMINISTIC_STEP', trace: name, step: i + 1, from: cur, event: evName, targets, message: `Trace "${name}" hit nondeterministic step ${i + 1}: (${cur}, ${evName}) -> [${targets.join(', ')}]` });
        break;
      }
      cur = candidates[0].to;
      if (candidates[0].set) Object.assign(ctx, candidates[0].set);
      stepsRun = i + 1;
      checkAll(stepsRun, evName);
    }
    traceResults.push({ name, ok: failures.length === 0, steps: stepsRun, final_state: cur, context: ctx, failures });
  }
  return { traceResults, traceViolations };
}

export function analyzeReachabilityAndCounterexamples(model) {
  const outgoing = new Map();
  for (const s of model.states) outgoing.set(s.id, []);
  for (const t of model.transitions) {
    if (!outgoing.has(t.from)) outgoing.set(t.from, []);
    outgoing.get(t.from).push(t);
  }
  const roots = model.initials?.length ? model.initials : model.initial ? [model.initial] : [];
  const parent = new Map();
  const reachable = new Set(roots);
  const queue = [...reachable];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    for (const edge of outgoing.get(cur) || []) {
      if (!reachable.has(edge.to)) {
        reachable.add(edge.to);
        parent.set(edge.to, { from: cur, event: edge.event });
        queue.push(edge.to);
      }
    }
  }
  const reconstructPath = (target) => {
    const steps = [target];
    let cur = target;
    while (parent.has(cur)) { const p = parent.get(cur); steps.push(`${p.from} --(${p.event})--> ${cur}`); cur = p.from; }
    return steps.length === 1 ? [target] : steps.slice(1).reverse();
  };
  const deadlocks = [];
  const unreachableStates = [];
  const invariantViolations = [];
  const counterexamples = [];
  for (const s of model.states) {
    const isReachable = roots.length === 0 || reachable.has(s.id);
    if (!isReachable) unreachableStates.push(s.id);
    if (isReachable && !s.terminal && (outgoing.get(s.id) || []).length === 0 && model.states.length > 1) {
      deadlocks.push(s.id);
      counterexamples.push({ target: s.id, kind: 'DEADLOCK', shortest_trace: reconstructPath(s.id) });
    }
    if (s.invariant_violation) {
      invariantViolations.push(s.id);
      if (isReachable) counterexamples.push({ target: s.id, kind: 'INVARIANT_VIOLATION', shortest_trace: reconstructPath(s.id) });
    }
  }
  const { traceResults, traceViolations } = replayTraces(model, outgoing);
  return {
    reachable: [...reachable], unreachableStates, deadlocks, invariantViolations, counterexamples,
    nondeterministicGuards: findNondeterministicGuards(model.transitions),
    forbiddenTransitionViolations: findForbiddenTransitionViolations(model, reachable),
    traceResults, traceViolations,
  };
}
