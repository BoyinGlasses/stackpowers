import { evalAst, normGuard, parseExpr } from './expr.mjs';

const DEFAULT_MAX_STATES = 10000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isBoundedModel(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw.actors) && raw.actors.length > 0) return true;
  if (raw.variables && typeof raw.variables === 'object' && !Array.isArray(raw.variables) && Array.isArray(raw.invariants)) {
    return true;
  }
  return false;
}

function parseVariableSpec(name, spec, initialContext) {
  if (FORBIDDEN_KEYS.has(name)) {
    throw new Error(`Forbidden variable name "${name}"`);
  }
  if (Array.isArray(spec)) {
    if (spec.length === 0) throw new Error(`Variable "${name}" domain array must be non-empty`);
    const initial = initialContext && Object.hasOwn(initialContext, name) ? initialContext[name] : spec[0];
    return { name, initial, domain: [...spec], domainSet: new Set(spec) };
  }
  if (spec && typeof spec === 'object') {
    let domain = null;
    if (Array.isArray(spec.domain)) {
      domain = [...spec.domain];
    } else if (Array.isArray(spec.values)) {
      domain = [...spec.values];
    } else if (Number.isInteger(spec.min) && Number.isInteger(spec.max) && spec.min <= spec.max) {
      domain = [];
      for (let v = spec.min; v <= spec.max; v++) domain.push(v);
    }
    if (domain && domain.length === 0) {
      throw new Error(`Variable "${name}" domain must be non-empty`);
    }
    const hasInit = Object.hasOwn(spec, 'initial');
    const initial = hasInit
      ? spec.initial
      : initialContext && Object.hasOwn(initialContext, name)
        ? initialContext[name]
        : domain
          ? domain[0]
          : null;
    return { name, initial, domain, domainSet: domain ? new Set(domain) : null };
  }
  return { name, initial: spec, domain: null, domainSet: null };
}

function compileAssignRhs(rhs, varSpec) {
  if (typeof rhs !== 'string') {
    return { kind: 'literal', value: rhs };
  }
  const trimmed = rhs.trim();
  const isQuoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2);
  if (isQuoted) {
    return { kind: 'ast', ast: parseExpr(trimmed) };
  }
  if (varSpec?.domainSet && varSpec.domainSet.has(rhs)) {
    return { kind: 'literal', value: rhs };
  }
  return { kind: 'ast', ast: parseExpr(trimmed) };
}

function compileInvariants(rawInvariants) {
  if (!Array.isArray(rawInvariants)) return [];
  return rawInvariants.map((item, idx) => {
    if (typeof item === 'string') {
      const expr = item.trim();
      return { name: expr, expr, ast: parseExpr(expr) };
    }
    if (item && typeof item === 'object') {
      const expr = String(item.expr ?? item.predicate ?? item.expression ?? '').trim();
      if (!expr) throw new Error(`Invariant at index ${idx} is missing an expression`);
      const name = String(item.name || item.id || expr);
      return { name, expr, ast: parseExpr(expr) };
    }
    throw new Error(`Invalid invariant entry at index ${idx}`);
  });
}

function normalizeActors(rawModel, varMap) {
  const rawActors = Array.isArray(rawModel.actors) && rawModel.actors.length > 0
    ? rawModel.actors
    : [{
        id: 'main',
        initial: rawModel.initial || (Array.isArray(rawModel.initials) ? rawModel.initials[0] : null),
        states: rawModel.states || [],
        transitions: rawModel.transitions || [],
      }];

  const seenIds = new Set();
  return rawActors.map((a, idx) => {
    const id = String(a.id || `actor_${idx + 1}`);
    if (FORBIDDEN_KEYS.has(id)) throw new Error(`Forbidden actor id "${id}"`);
    if (seenIds.has(id)) throw new Error(`Duplicate actor id "${id}"`);
    seenIds.add(id);

    const terminalStates = new Set();
    const stateIds = [];
    for (const st of Array.isArray(a.states) ? a.states : []) {
      if (typeof st === 'string') {
        stateIds.push(st);
      } else if (st && typeof st === 'object') {
        const sid = String(st.id);
        stateIds.push(sid);
        if (st.terminal) terminalStates.add(sid);
      }
    }

    const transitions = (Array.isArray(a.transitions) ? a.transitions : []).map((t) => {
      const guard = normGuard(t.guard);
      const rawAssign = t.assign && typeof t.assign === 'object'
        ? t.assign
        : t.set && typeof t.set === 'object'
          ? t.set
          : null;
      const compiledAssign = rawAssign
        ? Object.entries(rawAssign).map(([k, v]) => {
            if (FORBIDDEN_KEYS.has(k)) throw new Error(`Forbidden assignment target "${k}"`);
            return { key: k, rhs: compileAssignRhs(v, varMap.get(k)) };
          })
        : [];
      return {
        from: String(t.from),
        to: String(t.to),
        event: String(t.event || t.label || 'step'),
        guard,
        guardAst: guard ? parseExpr(guard) : null,
        assign: compiledAssign,
        code_ref: t.code_ref ? String(t.code_ref) : null,
      };
    });

    const initial = a.initial != null
      ? String(a.initial)
      : stateIds[0] || transitions[0]?.from || null;
    if (!initial) throw new Error(`Actor "${id}" has no initial state`);
    return { id, initial, states: stateIds, terminalStates, transitions };
  });
}

function makeStateKey(actorIds, varNames, actorStates, vars) {
  return JSON.stringify([
    actorIds.map((id) => actorStates[id]),
    varNames.map((name) => vars[name]),
  ]);
}

function reconstructTrace(nodes, nodeIdx, finalStep = null) {
  const steps = [];
  let cursor = nodeIdx;
  while (cursor > 0) {
    const n = nodes[cursor];
    steps.push({
      actor: n.actor,
      event: n.event,
      from: n.from,
      to: n.to,
      vars: { ...n.vars },
      actor_states: { ...n.actorStates },
    });
    cursor = n.parentIdx;
  }
  steps.reverse();
  if (finalStep) steps.push(finalStep);
  return steps.map((s, idx) => ({ step: idx + 1, ...s }));
}

function checkStateInvariants(invariants, vars, actorStates) {
  const env = { vars, actorStates };
  for (const inv of invariants) {
    if (!evalAst(inv.ast, env)) return inv;
  }
  return null;
}

function checkVarDomains(varSpecs, vars) {
  for (const spec of varSpecs) {
    if (spec.domainSet && !spec.domainSet.has(vars[spec.name])) {
      return spec;
    }
  }
  return null;
}

function buildFailureResult({
  kind, code, invariantName, invariantExpr, message,
  statesExplored, transitionsExplored, maxStates, initVars, initActorStates, trace,
}) {
  return {
    ok: false,
    verdict: 'FAIL',
    exitCode: 1,
    mode: 'bounded-bfs',
    states_explored: statesExplored,
    transitions_explored: transitionsExplored,
    max_states: maxStates,
    truncated: false,
    violated_invariant: invariantName,
    violated_invariant_expr: invariantExpr,
    violation_kind: kind,
    initial_state: { vars: { ...initVars }, actor_states: { ...initActorStates } },
    counterexample_trace: trace,
    counterexample: trace,
    counterexamples: [{ target: invariantName, kind, shortest_trace: trace }],
    violations: [{ code, invariant: invariantName, expr: invariantExpr, message }],
  };
}

export function exploreBoundedModel(rawModel, options = {}) {
  const rawMax = options.maxStates ?? rawModel?.max_states ?? DEFAULT_MAX_STATES;
  const maxStates = Number(rawMax);
  if (!Number.isInteger(maxStates) || maxStates < 1) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'INVALID_MAX_STATES',
      error: `max_states must be a positive integer (received: ${rawMax})`,
    };
  }

  let varSpecs;
  let actors;
  let invariants;
  try {
    const rawVars = rawModel?.variables && typeof rawModel.variables === 'object' ? rawModel.variables : {};
    const initCtx = rawModel?.initial_context && typeof rawModel.initial_context === 'object' ? rawModel.initial_context : null;
    varSpecs = Object.entries(rawVars).map(([name, spec]) => parseVariableSpec(name, spec, initCtx));
    const varMap = new Map(varSpecs.map((v) => [v.name, v]));
    actors = normalizeActors(rawModel, varMap);
    invariants = compileInvariants(rawModel?.invariants || []);
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'INVALID_BOUNDED_MODEL',
      error: `Invalid bounded model: ${err.message}`,
    };
  }

  const checkDeadlock = options.checkDeadlock ?? Boolean(rawModel?.check_deadlock);
  const actorIds = actors.map((a) => a.id);
  const varNames = varSpecs.map((v) => v.name);
  const initVars = Object.fromEntries(varSpecs.map((v) => [v.name, v.initial]));
  const initActorStates = Object.fromEntries(actors.map((a) => [a.id, a.initial]));

  // Validate initial state against invariants and variable domains
  const initBadInv = checkStateInvariants(invariants, initVars, initActorStates);
  if (initBadInv) {
    const trace = [{ step: 0, actor: null, event: 'INIT', from: null, to: null, vars: { ...initVars }, actor_states: { ...initActorStates } }];
    return buildFailureResult({
      kind: 'INVARIANT_VIOLATION', code: 'BOUNDED_INVARIANT_VIOLATION',
      invariantName: initBadInv.name, invariantExpr: initBadInv.expr,
      message: `Initial state violates invariant "${initBadInv.name}" (${initBadInv.expr})`,
      statesExplored: 1, transitionsExplored: 0, maxStates, initVars, initActorStates, trace,
    });
  }
  const initBadDom = checkVarDomains(varSpecs, initVars);
  if (initBadDom) {
    const trace = [{ step: 0, actor: null, event: 'INIT', from: null, to: null, vars: { ...initVars }, actor_states: { ...initActorStates } }];
    return buildFailureResult({
      kind: 'DOMAIN_VIOLATION', code: 'BOUNDED_DOMAIN_VIOLATION',
      invariantName: `domain:${initBadDom.name}`, invariantExpr: null,
      message: `Initial value ${JSON.stringify(initVars[initBadDom.name])} for "${initBadDom.name}" is outside declared domain`,
      statesExplored: 1, transitionsExplored: 0, maxStates, initVars, initActorStates, trace,
    });
  }

  const nodes = [{ parentIdx: -1, actor: null, event: 'INIT', from: null, to: null, vars: initVars, actorStates: initActorStates }];
  const visited = new Set([makeStateKey(actorIds, varNames, initActorStates, initVars)]);
  let head = 0;
  let transitionsExplored = 0;
  let truncated = false;

  outer: while (head < nodes.length) {
    const curIdx = head++;
    const cur = nodes[curIdx];
    let enabledCount = 0;

    for (const actor of actors) {
      const curState = cur.actorStates[actor.id];
      const env = { vars: cur.vars, actorStates: cur.actorStates, state: curState };
      for (const t of actor.transitions) {
        if (t.from !== '*' && t.from !== curState) continue;
        if (t.guardAst && !evalAst(t.guardAst, env)) continue;

        enabledCount++;
        transitionsExplored++;
        const nextActorStates = { ...cur.actorStates, [actor.id]: t.to };
        const nextVars = { ...cur.vars };
        for (const step of t.assign) {
          nextVars[step.key] = step.rhs.kind === 'literal' ? step.rhs.value : evalAst(step.rhs.ast, env);
        }

        const stepRecord = {
          actor: actor.id, event: t.event, from: curState, to: t.to,
          vars: { ...nextVars }, actor_states: { ...nextActorStates },
        };

        const badInv = checkStateInvariants(invariants, nextVars, nextActorStates);
        if (badInv) {
          const trace = reconstructTrace(nodes, curIdx, stepRecord);
          return buildFailureResult({
            kind: 'INVARIANT_VIOLATION', code: 'BOUNDED_INVARIANT_VIOLATION',
            invariantName: badInv.name, invariantExpr: badInv.expr,
            message: `Invariant "${badInv.name}" (${badInv.expr}) violated in ${trace.length} step(s)`,
            statesExplored: visited.size, transitionsExplored, maxStates, initVars, initActorStates, trace,
          });
        }

        const badDom = checkVarDomains(varSpecs, nextVars);
        if (badDom) {
          const trace = reconstructTrace(nodes, curIdx, stepRecord);
          return buildFailureResult({
            kind: 'DOMAIN_VIOLATION', code: 'BOUNDED_DOMAIN_VIOLATION',
            invariantName: `domain:${badDom.name}`, invariantExpr: null,
            message: `Assignment set "${badDom.name}" to ${JSON.stringify(nextVars[badDom.name])} outside declared domain`,
            statesExplored: visited.size, transitionsExplored, maxStates, initVars, initActorStates, trace,
          });
        }

        const nextKey = makeStateKey(actorIds, varNames, nextActorStates, nextVars);
        if (!visited.has(nextKey)) {
          if (visited.size >= maxStates) {
            truncated = true;
            break outer;
          }
          visited.add(nextKey);
          nodes.push({
            parentIdx: curIdx, actor: actor.id, event: t.event, from: curState, to: t.to,
            vars: nextVars, actorStates: nextActorStates,
          });
        }
      }
    }

    if (checkDeadlock && enabledCount === 0) {
      const allTerminal = actors.every((a) => a.terminalStates.has(cur.actorStates[a.id]));
      if (!allTerminal) {
        const trace = curIdx === 0
          ? [{ step: 0, actor: null, event: 'INIT', from: null, to: null, vars: { ...cur.vars }, actor_states: { ...cur.actorStates } }]
          : reconstructTrace(nodes, curIdx);
        return buildFailureResult({
          kind: 'DEADLOCK', code: 'BOUNDED_DEADLOCK',
          invariantName: 'DEADLOCK', invariantExpr: null,
          message: `Deadlock reached in ${trace.length} step(s): no actor has an enabled transition`,
          statesExplored: visited.size, transitionsExplored, maxStates, initVars, initActorStates, trace,
        });
      }
    }
  }

  if (truncated) {
    return {
      ok: false,
      verdict: 'INCONCLUSIVE',
      exitCode: 2,
      code: 'E10_BOUNDED_TRUNCATED',
      mode: 'bounded-bfs',
      states_explored: visited.size,
      transitions_explored: transitionsExplored,
      max_states: maxStates,
      truncated: true,
      violated_invariant: null,
      initial_state: { vars: { ...initVars }, actor_states: { ...initActorStates } },
      counterexample_trace: [],
      counterexample: [],
      counterexamples: [],
      violations: [{
        code: 'BOUNDED_STATE_SPACE_TRUNCATED',
        max_states: maxStates,
        states_explored: visited.size,
        message: `Bounded BFS hit max_states=${maxStates} cap (${visited.size} states explored) without exhaustive coverage`,
      }],
      message: `State space truncated at max_states=${maxStates}; increase max_states for exhaustive verification.`,
    };
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    mode: 'bounded-bfs',
    states_explored: visited.size,
    transitions_explored: transitionsExplored,
    max_states: maxStates,
    truncated: false,
    violated_invariant: null,
    initial_state: { vars: { ...initVars }, actor_states: { ...initActorStates } },
    counterexample_trace: [],
    counterexample: [],
    counterexamples: [],
    violations: [],
  };
}
