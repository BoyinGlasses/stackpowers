const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normGuard(g) {
  return g == null || String(g).trim() === '' ? null : String(g).trim().replace(/\s+/g, ' ');
}

export function compareOp(lhs, op, rhs) {
  if (op === '==' || op === '===') return lhs === rhs;
  if (op === '!=' || op === '!==') return lhs !== rhs;
  const a = Number(lhs);
  const b = Number(rhs);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  if (op === '>=') return a >= b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  if (op === '<') return a < b;
  return false;
}

function tokenize(source) {
  const s = String(source ?? '');
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }

    // Two- and three-character operators
    const three = s.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'op', value: three, pos: i });
      i += 3;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '!' || ch === '+' || ch === '-') {
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch, pos: i });
      i++;
      continue;
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let out = '';
      let closed = false;
      while (i < s.length) {
        const c = s[i];
        if (c === '\\') {
          if (i + 1 >= s.length) throw new SyntaxError(`Unterminated escape in string at ${start}`);
          const next = s[i + 1];
          out += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
          i += 2;
          continue;
        }
        if (c === quote) { closed = true; i++; break; }
        out += c;
        i++;
      }
      if (!closed) throw new SyntaxError(`Unterminated string literal at ${start}`);
      tokens.push({ type: 'string', value: out, pos: start });
      continue;
    }

    // Numeric literals
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < s.length && /[0-9]/.test(s[i])) i++;
      if (s[i] === '.' && /[0-9]/.test(s[i + 1] || '')) {
        i++;
        while (i < s.length && /[0-9]/.test(s[i])) i++;
      }
      tokens.push({ type: 'number', value: Number(s.slice(start, i)), pos: start });
      continue;
    }

    // Identifiers and dotted actor/var references (e.g., a.state)
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_.]/.test(s[i])) i++;
      const word = s.slice(start, i);
      if (word.endsWith('.') || word.includes('..')) {
        throw new SyntaxError(`Invalid identifier "${word}" at ${start}`);
      }
      if (word === 'true' || word === 'false') {
        tokens.push({ type: 'boolean', value: word === 'true', pos: start });
      } else if (word === 'null') {
        tokens.push({ type: 'null', value: null, pos: start });
      } else {
        const parts = word.split('.');
        if (parts.some((p) => !p || FORBIDDEN_KEYS.has(p))) {
          throw new SyntaxError(`Forbidden identifier "${word}" at ${start}`);
        }
        tokens.push({ type: 'ident', value: word, pos: start });
      }
      continue;
    }

    throw new SyntaxError(`Unexpected character "${ch}" at position ${i}`);
  }
  return tokens;
}

export function parseExpr(source) {
  const tokens = tokenize(source);
  if (tokens.length === 0) throw new SyntaxError('Empty expression');
  let idx = 0;
  const peek = () => tokens[idx] || null;
  const consume = () => tokens[idx++];

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseAnd() };
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === 'op' && peek().value === '&&') {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseEquality() };
    }
    return left;
  }

  function parseEquality() {
    let left = parseRelational();
    while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=' || peek().value === '===' || peek().value === '!==')) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseRelational() };
    }
    return left;
  }

  function parseRelational() {
    let left = parseAdditive();
    while (peek()?.type === 'op' && (peek().value === '<' || peek().value === '<=' || peek().value === '>' || peek().value === '>=')) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseAdditive() };
    }
    return left;
  }

  function parseAdditive() {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      left = { kind: 'binary', op, left, right: parseUnary() };
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === 'op' && (peek().value === '!' || peek().value === '-')) {
      const op = consume().value;
      return { kind: 'unary', op, arg: parseUnary() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new SyntaxError('Unexpected end of expression');
    if (tok.type === 'number' || tok.type === 'string' || tok.type === 'boolean' || tok.type === 'null') {
      consume();
      return { kind: 'literal', value: tok.value };
    }
    if (tok.type === 'ident') {
      consume();
      return { kind: 'ident', name: tok.value };
    }
    if (tok.type === 'paren' && tok.value === '(') {
      consume();
      const inner = parseOr();
      const close = peek();
      if (!close || close.type !== 'paren' || close.value !== ')') {
        throw new SyntaxError('Missing closing parenthesis ")"');
      }
      consume();
      return inner;
    }
    throw new SyntaxError(`Unexpected token "${tok.value}" at position ${tok.pos}`);
  }

  const ast = parseOr();
  if (idx < tokens.length) {
    const extra = tokens[idx];
    throw new SyntaxError(`Unexpected trailing token "${extra.value}" at position ${extra.pos}`);
  }
  return ast;
}

function resolveIdent(name, env) {
  const vars = env?.vars;
  const actorStates = env?.actorStates;
  const ctx = env?.ctx;

  if (name.includes('.')) {
    const parts = name.split('.');
    if (parts.length === 2) {
      const [head, prop] = parts;
      if (prop === 'state' && actorStates && Object.hasOwn(actorStates, head)) {
        return actorStates[head];
      }
      if (head === 'vars' && vars && Object.hasOwn(vars, prop)) {
        return vars[prop];
      }
    }
    if (ctx && Object.hasOwn(ctx, name)) return ctx[name];
    return undefined;
  }

  if (name === 'state' && env?.state !== undefined) return env.state;
  if (vars && Object.hasOwn(vars, name)) return vars[name];
  if (actorStates && Object.hasOwn(actorStates, name)) return actorStates[name];
  if (ctx && Object.hasOwn(ctx, name)) return ctx[name];
  return undefined;
}

export function evalAst(node, env = {}) {
  if (node.kind === 'literal') return node.value;
  if (node.kind === 'ident') return resolveIdent(node.name, env);
  if (node.kind === 'unary') {
    const val = evalAst(node.arg, env);
    if (node.op === '!') return !val;
    if (node.op === '-') return -Number(val);
    throw new Error(`Unsupported unary operator: ${node.op}`);
  }
  if (node.kind === 'binary') {
    if (node.op === '&&') return Boolean(evalAst(node.left, env)) && Boolean(evalAst(node.right, env));
    if (node.op === '||') return Boolean(evalAst(node.left, env)) || Boolean(evalAst(node.right, env));
    const lhs = evalAst(node.left, env);
    const rhs = evalAst(node.right, env);
    if (node.op === '+') {
      if (typeof lhs === 'number' && typeof rhs === 'number') return lhs + rhs;
      if (typeof lhs === 'string' || typeof rhs === 'string') return `${lhs ?? ''}${rhs ?? ''}`;
      return Number(lhs) + Number(rhs);
    }
    if (node.op === '-') return Number(lhs) - Number(rhs);
    return compareOp(lhs, node.op, rhs);
  }
  throw new Error(`Unknown AST node kind: ${node?.kind}`);
}

export function evalExpr(source, env = {}) {
  return evalAst(parseExpr(source), env);
}

export function evalExprSafe(source, env = {}) {
  try {
    return { ok: true, value: evalExpr(source, env) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
