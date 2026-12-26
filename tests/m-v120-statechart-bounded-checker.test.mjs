import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkStatechartPreservation,
  exploreBoundedModel,
  parseExpr,
  evalExpr,
} from '../tools/lib/statechart-check.mjs';

function makeTempDir(t, prefix = 'sp-v120-sc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function makeMockProverScript(dir, filename, bodyLines) {
  const p = path.join(dir, filename);
  fs.writeFileSync(p, `${bodyLines.join('\n')}\n`, 'utf8');
  return p;
}

test('v1.2.0 expr: safe recursive-descent parser supports operators, precedence, and actor/var refs', () => {
  const env = {
    vars: { lock: 'a', seq: 2, active: true, count: -1 },
    actorStates: { a: 'cs', b: 'idle' },
  };
  assert.equal(evalExpr('!(a == "cs" && b == "cs")', env), true);
  assert.equal(evalExpr('a.state == "cs" && b.state == "idle"', env), true);
  assert.equal(evalExpr('lock == "free" || seq >= 2', env), true);
  assert.equal(evalExpr('seq + 1 == 3 && seq - 2 == 0', env), true);
  assert.equal(evalExpr('count == -1 && active == true && !false', env), true);
  assert.equal(evalExpr('seq < 3 && seq <= 2 && seq > 1 && seq != 0', env), true);
  assert.equal(evalExpr("(a == 'cs' && lock == 'a') || b == 'cs'", env), true);

  // Security: rejects function calls, arbitrary JS, and prototype-polluting lookups
  assert.throws(() => parseExpr('process.exit(1)'), /unexpected|invalid/i);
  assert.throws(() => parseExpr('__proto__ == null'), /forbidden|invalid/i);
  assert.throws(() => parseExpr('constructor == "x"'), /forbidden|invalid/i);
  assert.throws(() => parseExpr('a.prototype == "x"'), /forbidden|invalid/i);
  assert.throws(() => parseExpr('seq; lock'), /unexpected|invalid/i);
});

test('v1.2.0 bounded BFS: classic mutex race condition finds shortest counterexample trace', () => {
  const racyMutex = {
    variables: {
      lock: ['free', 'a', 'b'],
    },
    actors: [
      {
        id: 'a',
        initial: 'idle',
        transitions: [
          { from: 'idle', to: 'checked', event: 'check_free', guard: 'lock == "free"' },
          { from: 'checked', to: 'cs', event: 'enter_cs', assign: { lock: 'a' } },
          { from: 'cs', to: 'idle', event: 'release', assign: { lock: 'free' } },
        ],
      },
      {
        id: 'b',
        initial: 'idle',
        transitions: [
          { from: 'idle', to: 'checked', event: 'check_free', guard: 'lock == "free"' },
          { from: 'checked', to: 'cs', event: 'enter_cs', assign: { lock: 'b' } },
          { from: 'cs', to: 'idle', event: 'release', assign: { lock: 'free' } },
        ],
      },
    ],
    invariants: [
      { name: 'mutual_exclusion', expr: '!(a == "cs" && b == "cs")' },
    ],
  };

  const res = checkStatechartPreservation({ model: racyMutex });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.exitCode, 1);
  assert.equal(res.truncated, false);
  assert.equal(res.violated_invariant, 'mutual_exclusion');
  assert.ok(res.states_explored > 0);
  assert.ok(Array.isArray(res.counterexample_trace));
  assert.deepEqual(res.counterexample, res.counterexample_trace);
  // Shortest interleaving: a.check_free, b.check_free, a.enter_cs, b.enter_cs (4 steps)
  assert.equal(res.counterexample_trace.length, 4, JSON.stringify(res.counterexample_trace));
  const last = res.counterexample_trace[res.counterexample_trace.length - 1];
  assert.equal(last.step, 4);
  assert.equal(last.actor_states.a, 'cs');
  assert.equal(last.actor_states.b, 'cs');
  assert.ok(last.actor === 'a' || last.actor === 'b');
  assert.equal(last.event, 'enter_cs');
  assert.equal(last.from, 'checked');
  assert.equal(last.to, 'cs');
  assert.ok(last.vars && typeof last.vars.lock === 'string');
});

test('v1.2.0 bounded BFS: stale-response race condition caught and fixed with seq guard', () => {
  const staleRace = {
    variables: {
      seq: { initial: 0, domain: [0, 1, 2] },
      req_seq: { initial: 0, domain: [0, 1, 2] },
      applied: { initial: 0, domain: [0, 1, 2] },
    },
    actors: [
      {
        id: 'client',
        initial: 'idle',
        transitions: [
          { from: 'idle', to: 'inflight', event: 'send_req1', guard: 'seq < 2', assign: { seq: 'seq + 1', req_seq: 'seq + 1' } },
          { from: 'inflight', to: 'supersede', event: 'send_req2', guard: 'seq < 2 && worker == "wait"', assign: { seq: 'seq + 1' } },
        ],
      },
      {
        id: 'worker',
        initial: 'wait',
        transitions: [
          { from: 'wait', to: 'done', event: 'apply_stale', guard: 'client == "supersede"', assign: { applied: 'req_seq' } },
        ],
      },
    ],
    invariants: ['worker != "done" || applied == seq'],
  };

  const bad = exploreBoundedModel(staleRace);
  assert.equal(bad.verdict, 'FAIL');
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.violated_invariant, 'worker != "done" || applied == seq');
  assert.equal(bad.counterexample_trace.length, 3);
  assert.equal(bad.counterexample_trace[2].event, 'apply_stale');

  // Fixed: guard worker apply with req_seq == seq so stale responses are dropped
  const fixed = {
    ...staleRace,
    actors: [
      staleRace.actors[0],
      {
        id: 'worker',
        initial: 'wait',
        transitions: [
          { from: 'wait', to: 'done', event: 'apply_fresh', guard: 'req_seq == seq && seq > 0', assign: { applied: 'req_seq' } },
        ],
      },
    ],
  };
  const ok = checkStatechartPreservation({ model: fixed });
  assert.equal(ok.ok, true);
  assert.equal(ok.verdict, 'PASS', JSON.stringify(ok));
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.truncated, false);
  assert.ok(ok.states_explored > 0);
  assert.deepEqual(ok.counterexample_trace, []);
});

test('v1.2.0 bounded BFS: fixed atomic mutex passes exhaustively with zero violations', () => {
  const safeMutex = {
    variables: {
      lock: ['free', 'a', 'b'],
      owner: { initial: 'none', domain: ['none', 'a', 'b'] },
    },
    actors: [
      {
        id: 'a',
        initial: 'idle',
        transitions: [
          { from: 'idle', to: 'cs', event: 'acquire', guard: 'lock == "free"', assign: { lock: 'a', owner: 'a' } },
          { from: 'cs', to: 'idle', event: 'release', guard: 'lock == "a"', assign: { lock: 'free', owner: 'none' } },
        ],
      },
      {
        id: 'b',
        initial: 'idle',
        transitions: [
          { from: 'idle', to: 'cs', event: 'acquire', guard: 'lock == "free"', assign: { lock: 'b', owner: 'b' } },
          { from: 'cs', to: 'idle', event: 'release', guard: 'lock == "b"', assign: { lock: 'free', owner: 'none' } },
        ],
      },
    ],
    invariants: [
      '!(a == "cs" && b == "cs")',
      'lock == "free" || owner != "none"',
      'a != "cs" || lock == "a"',
      'b != "cs" || lock == "b"',
    ],
  };

  const res = checkStatechartPreservation({ model: safeMutex });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  assert.equal(res.exitCode, 0);
  assert.equal(res.truncated, false);
  assert.equal(res.states_explored, 3);
  assert.match(res.mermaid, /^stateDiagram-v2/);
});

test('v1.2.0 bounded BFS: max_states cap reports INCONCLUSIVE with truncated=true', () => {
  const bigCounter = {
    variables: {
      x: { initial: 0, domain: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
      y: { initial: 0, domain: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
    },
    actors: [
      {
        id: 'p1',
        initial: 'run',
        transitions: [{ from: 'run', to: 'run', event: 'inc_x', guard: 'x < 9', assign: { x: 'x + 1' } }],
      },
      {
        id: 'p2',
        initial: 'run',
        transitions: [{ from: 'run', to: 'run', event: 'inc_y', guard: 'y < 9', assign: { y: 'y + 1' } }],
      },
    ],
    invariants: ['x <= 9 && y <= 9'],
    max_states: 100,
  };

  // Override via maxStates option to force truncation well below 100 states
  const trunc = checkStatechartPreservation({ model: bigCounter, maxStates: 10 });
  assert.equal(trunc.ok, false);
  assert.equal(trunc.verdict, 'INCONCLUSIVE');
  assert.equal(trunc.exitCode, 2);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.states_explored, 10);
  assert.equal(trunc.code, 'E10_BOUNDED_TRUNCATED');

  // With sufficient maxStates (100), full 10x10 space completes with PASS
  const full = checkStatechartPreservation({ model: bigCounter, maxStates: 100 });
  assert.equal(full.ok, true);
  assert.equal(full.verdict, 'PASS');
  assert.equal(full.exitCode, 0);
  assert.equal(full.truncated, false);
  assert.equal(full.states_explored, 100);
});

test('v1.2.0 bounded BFS: domain overflow and optional deadlock check fail cleanly', () => {
  const overflowModel = {
    variables: { seq: [0, 1] },
    actors: [
      {
        id: 'a',
        initial: 's0',
        transitions: [{ from: 's0', to: 's0', event: 'bump', assign: { seq: 'seq + 1' } }],
      },
    ],
    invariants: ['seq >= 0'],
  };
  const over = exploreBoundedModel(overflowModel);
  assert.equal(over.verdict, 'FAIL');
  assert.equal(over.exitCode, 1);
  assert.equal(over.violated_invariant, 'domain:seq');
  assert.equal(over.counterexample_trace.length, 2);

  const deadlockModel = {
    variables: { lockA: ['free', 'a', 'b'], lockB: ['free', 'a', 'b'] },
    check_deadlock: true,
    actors: [
      {
        id: 'a',
        initial: 'start',
        transitions: [
          { from: 'start', to: 'hasA', event: 'takeA', guard: 'lockA == "free"', assign: { lockA: 'a' } },
          { from: 'hasA', to: 'done', event: 'takeB', guard: 'lockB == "free"', assign: { lockB: 'a' } },
        ],
      },
      {
        id: 'b',
        initial: 'start',
        transitions: [
          { from: 'start', to: 'hasB', event: 'takeB', guard: 'lockB == "free"', assign: { lockB: 'b' } },
          { from: 'hasB', to: 'done', event: 'takeA', guard: 'lockA == "free"', assign: { lockA: 'b' } },
        ],
      },
    ],
    invariants: ['!(a == "done" && b == "done")'],
  };
  const dl = exploreBoundedModel(deadlockModel);
  assert.equal(dl.verdict, 'FAIL');
  assert.equal(dl.exitCode, 1);
  assert.equal(dl.violated_invariant, 'DEADLOCK');
  assert.equal(dl.counterexample_trace.length, 2);
});

test('v1.2.0 prover bridge: missing tlc/lean returns honest BLOCKED (E10_PROVER_UNAVAILABLE)', (t) => {
  const dir = makeTempDir(t, 'sp-v120-missing-');
  const emptyBin = path.join(dir, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const tlaPath = path.join(dir, 'Mutex.tla');
  const cfgPath = path.join(dir, 'Mutex.cfg');
  const leanPath = path.join(dir, 'Proof.lean');
  fs.writeFileSync(tlaPath, '---- MODULE Mutex ----\nVARIABLE state\nInit == state = "Idle"\nNext == state\' = "Done"\n====\n', 'utf8');
  fs.writeFileSync(cfgPath, 'INIT Init\nNEXT Next\n', 'utf8');
  fs.writeFileSync(leanPath, 'inductive S where | Idle | Done\n', 'utf8');

  const isolatedEnv = { PATH: emptyBin, TLA2TOOLS_JAR: '' };

  const tlcMissing = checkStatechartPreservation({ modelPath: tlaPath, bridge: 'tlc', env: isolatedEnv });
  assert.equal(tlcMissing.ok, false);
  assert.equal(tlcMissing.verdict, 'BLOCKED');
  assert.equal(tlcMissing.exitCode, 2);
  assert.equal(tlcMissing.code, 'E10_PROVER_UNAVAILABLE');
  assert.equal(tlcMissing.prover_bridge.status, 'unavailable');

  const leanMissing = checkStatechartPreservation({ modelPath: leanPath, bridge: 'lean', env: isolatedEnv });
  assert.equal(leanMissing.ok, false);
  assert.equal(leanMissing.verdict, 'BLOCKED');
  assert.equal(leanMissing.exitCode, 2);
  assert.equal(leanMissing.code, 'E10_PROVER_UNAVAILABLE');
  assert.equal(leanMissing.prover_bridge.status, 'unavailable');

  // auto on raw .tla with no JSON model -> BLOCKED E10_PROVER_UNAVAILABLE
  const rawAuto = checkStatechartPreservation({ modelPath: tlaPath, bridge: 'auto', env: isolatedEnv });
  assert.equal(rawAuto.verdict, 'BLOCKED');
  assert.equal(rawAuto.exitCode, 2);
  assert.equal(rawAuto.code, 'E10_PROVER_UNAVAILABLE');

  // auto on JSON bounded model referencing tla_spec -> passes built-in BFS cleanly with unavailable bridge note
  const jsonModelPath = path.join(dir, 'model.json');
  fs.writeFileSync(
    jsonModelPath,
    JSON.stringify({
      tla_spec: 'Mutex.tla',
      variables: { lock: ['free', 'a'] },
      actors: [{ id: 'a', initial: 'idle', transitions: [{ from: 'idle', to: 'cs', event: 'go', guard: 'lock == "free"', assign: { lock: 'a' } }] }],
      invariants: ['lock == "free" || a == "cs"'],
    }),
    'utf8',
  );
  const autoJson = checkStatechartPreservation({ modelPath: jsonModelPath, bridge: 'auto', env: isolatedEnv });
  assert.equal(autoJson.ok, true);
  assert.equal(autoJson.verdict, 'PASS', JSON.stringify(autoJson));
  assert.equal(autoJson.exitCode, 0);
  assert.equal(autoJson.prover_bridge.requested, 'auto');
  assert.equal(autoJson.prover_bridge.status, 'unavailable');
});

test('v1.2.0 prover bridge: mock executable proves real spawnSync (shell: false) for TLC and Lean', (t) => {
  const dir = makeTempDir(t, 'sp-v120-mock-prover-');
  const tlaPath = path.join(dir, 'Spec.tla');
  const cfgPath = path.join(dir, 'Spec.cfg');
  const jarPath = path.join(dir, 'tla2tools.jar');
  const leanPath = path.join(dir, 'Spec.lean');
  fs.writeFileSync(tlaPath, '---- MODULE Spec ----\n====\n', 'utf8');
  fs.writeFileSync(cfgPath, 'INIT Init\nNEXT Next\n', 'utf8');
  fs.writeFileSync(jarPath, 'fake-jar', 'utf8');
  fs.writeFileSync(leanPath, 'inductive S where | Idle | Done\n', 'utf8');

  // 1. Mock TLC failing with invariant violation trace
  const mockTlcFail = makeMockProverScript(dir, 'mock-tlc-fail.mjs', [
    'const args = process.argv.slice(2);',
    'if (args.includes("-h")) { console.log("TLC2 Version 2.18"); process.exit(0); }',
    'console.log("Error: Invariant MutualExclusion is violated.");',
    'console.log("State 1: <Initial predicate>");',
    'console.log("/\\\\ a = \\"idle\\"");',
    'console.log("/\\\\ lock = \\"free\\"");',
    'console.log("State 2: <EnterA line 10>");',
    'console.log("/\\\\ a = \\"cs\\"");',
    'console.log("/\\\\ lock = \\"a\\"");',
    'console.log("42 states generated, 12 distinct states found");',
    'process.exit(12);',
  ]);
  const tlcFailRes = checkStatechartPreservation({
    modelPath: tlaPath,
    bridge: 'tlc',
    proverBinaries: { tlc: { command: process.execPath, args: [mockTlcFail] } },
  });
  assert.equal(tlcFailRes.ok, false);
  assert.equal(tlcFailRes.verdict, 'FAIL');
  assert.equal(tlcFailRes.exitCode, 1);
  assert.equal(tlcFailRes.violated_invariant, 'MutualExclusion');
  assert.equal(tlcFailRes.prover_bridge.prover, 'tlc');
  assert.equal(tlcFailRes.prover_bridge.status, 'failed');
  assert.equal(tlcFailRes.counterexample_trace.length, 2);
  assert.equal(tlcFailRes.counterexample_trace[1].state_num, 2);

  // 2. Mock Java + TLA2TOOLS_JAR passing path (verifies -XX:+UseParallelGC -cp <jar> tlc2.TLC)
  const mockJavaPass = makeMockProverScript(dir, 'mock-java-pass.mjs', [
    'const args = process.argv.slice(2);',
    'if (args.includes("-version")) { console.error("openjdk version 21"); process.exit(0); }',
    'if (!args.includes("-XX:+UseParallelGC") || !args.includes("tlc2.TLC")) { console.error("bad java args: " + args.join(" ")); process.exit(2); }',
    'console.log("Model checking completed. No error has been found.");',
    'console.log("18 states generated, 9 distinct states found");',
    'process.exit(0);',
  ]);
  const emptyBin = path.join(dir, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const javaPassRes = checkStatechartPreservation({
    modelPath: tlaPath,
    bridge: 'tlc',
    env: { PATH: emptyBin, TLA2TOOLS_JAR: jarPath },
    proverBinaries: { java: { command: process.execPath, args: [mockJavaPass] } },
  });
  assert.equal(javaPassRes.ok, true);
  assert.equal(javaPassRes.verdict, 'PASS', JSON.stringify(javaPassRes));
  assert.equal(javaPassRes.exitCode, 0);
  assert.equal(javaPassRes.prover_bridge.status, 'passed');
  assert.equal(javaPassRes.prover_bridge.states_distinct, 9);

  // 3. Mock Lean: clean pass vs sorry warning fail
  const mockLeanPass = makeMockProverScript(dir, 'mock-lean-pass.mjs', [
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { console.log("Lean (version 4.12.0)"); process.exit(0); }',
    'process.exit(0);',
  ]);
  const leanOk = checkStatechartPreservation({
    modelPath: leanPath,
    bridge: 'lean',
    proverBinaries: { lean: { command: process.execPath, args: [mockLeanPass] } },
  });
  assert.equal(leanOk.ok, true);
  assert.equal(leanOk.verdict, 'PASS', JSON.stringify(leanOk));
  assert.equal(leanOk.prover_bridge.status, 'passed');

  const mockLeanSorry = makeMockProverScript(dir, 'mock-lean-sorry.mjs', [
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { console.log("Lean (version 4.12.0)"); process.exit(0); }',
    'console.error("Spec.lean:1:0: warning: declaration uses \'sorry\'");',
    'process.exit(0);',
  ]);
  const leanSorry = checkStatechartPreservation({
    modelPath: leanPath,
    bridge: 'lean',
    proverBinaries: { lean: { command: process.execPath, args: [mockLeanSorry] } },
  });
  assert.equal(leanSorry.ok, false);
  assert.equal(leanSorry.verdict, 'FAIL');
  assert.equal(leanSorry.exitCode, 1);
  assert.equal(leanSorry.prover_bridge.status, 'failed');
});

test('v1.2.0 legacy compatibility: single-machine statechart checks keep exact legacy behavior', () => {
  const model = {
    initial: 'Idle',
    states: [
      { id: 'Idle' },
      { id: 'Done', terminal: true },
    ],
    transitions: [{ from: 'Idle', to: 'Done', event: 'go' }],
  };
  const res = checkStatechartPreservation({ model });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'PASS');
  assert.equal(res.exitCode, 0);
  assert.equal(res.format, 'json');
  assert.equal(res.state_count, 2);
  assert.equal(res.transition_count, 1);
  assert.equal(res.diagram_preserved, true);
  assert.equal(res.model_sound, true);
});

test('v1.2.0 edge cases: bridge=off skips prover, invalid options block, and bounded replay works', (t) => {
  const dir = makeTempDir(t, 'sp-v120-edge-');
  const outMermaid = path.join(dir, 'bounded.mmd');
  const dumpPath = path.join(dir, 'replayed.json');
  const driverPath = makeMockProverScript(dir, 'replay-bounded.mjs', [
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(dumpPath)}, process.env.SP_COUNTEREXAMPLES_JSON || '[]', 'utf8');`,
  ]);

  const badBridge = checkStatechartPreservation({ model: { initial: 'A', states: ['A'], transitions: [] }, bridge: 'z3' });
  assert.equal(badBridge.verdict, 'BLOCKED');
  assert.equal(badBridge.exitCode, 2);
  assert.equal(badBridge.code, 'INVALID_BRIDGE_MODE');

  const badMax = exploreBoundedModel({
    variables: { x: [0, 1] },
    actors: [{ id: 'a', initial: 's0', transitions: [] }],
    invariants: ['x == 0'],
  }, { maxStates: 0 });
  assert.equal(badMax.verdict, 'BLOCKED');
  assert.equal(badMax.exitCode, 2);
  assert.equal(badMax.code, 'INVALID_MAX_STATES');

  const modelWithBrokenSpec = {
    tla_spec: 'NonExistent.tla',
    variables: { lock: ['free', 'a', 'b'] },
    actors: [
      { id: 'a', initial: 'idle', transitions: [{ from: 'idle', to: 'cs', event: 'go', assign: { lock: 'a' } }] },
      { id: 'b', initial: 'idle', transitions: [{ from: 'idle', to: 'cs', event: 'go', assign: { lock: 'b' } }] },
    ],
    invariants: ['!(a == "cs" && b == "cs")'],
  };

  // bridge='off' ignores missing tla_spec cleanly; replay driver receives shortest bounded counterexample
  const res = checkStatechartPreservation({
    model: modelWithBrokenSpec,
    bridge: 'off',
    emitMermaidPath: outMermaid,
    replayDriverPath: driverPath,
    requireReplay: true,
    repoDir: dir,
  });
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.exitCode, 1);
  assert.equal(res.prover_bridge, undefined);
  assert.equal(res.runtime_replayed, true);
  assert.equal(fs.existsSync(outMermaid), true);
  const replayed = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].shortest_trace.length, 2);
});
