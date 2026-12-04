import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import opencodePluginDefault, {
  StackpowersPlugin,
} from '../index.js';
import { BOOTSTRAP_MARKER, isChildSession } from '../.opencode/plugins/stackpowers.js';
import { lintSkillTriggers, routePreflight } from '../tools/lib/trigger-lint.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const SESSION_HOOK = path.join(REPO_ROOT, 'hooks', 'session-start.mjs');

function runSp(args) {
  const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout);
}

test('hooks/session-start.mjs emits Claude hookSpecificOutput ONLY (no additional_context)', () => {
  const out = execFileSync(process.execPath, [SESSION_HOOK], {
    cwd: REPO_ROOT,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: '' },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.additional_context, undefined);
  assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(parsed.hookSpecificOutput?.additionalContext || '', /<EXTREMELY_IMPORTANT>/);
  assert.match(parsed.hookSpecificOutput?.additionalContext || '', /Using Stackpowers/);
});

test('hooks/session-start.mjs and root hooks.json emit Antigravity injectSteps JSON', () => {
  const out = execFileSync(process.execPath, [SESSION_HOOK, '--agy'], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGY_PLUGIN_ROOT: REPO_ROOT },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.ok(Array.isArray(parsed.injectSteps));
  assert.match(parsed.injectSteps[0]?.systemMessage?.systemMessage || '', /<EXTREMELY_IMPORTANT>/);

  // Also test Antigravity root hooks.json node -e probe directly
  const hooksJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const cmd = hooksJson['stackpowers-session-start'].SessionStart[0].command;
  const codeMatch = cmd.match(/^node -e "(.*)"$/);
  assert.ok(codeMatch, 'Antigravity hook command must be node -e "..."');
  const script = codeMatch[1].replace(/\\"/g, '"');
  const agyHookOut = execFileSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    env: { ...process.env, PLUGIN_ROOT: REPO_ROOT },
    encoding: 'utf8',
  });
  const agyParsed = JSON.parse(agyHookOut);
  assert.ok(Array.isArray(agyParsed.injectSteps));
});

test('OpenCode V1/V2 plugin deduplicates bootstrap and skips child sessions with parentID', async () => {
  // V1 test
  const v1 = await StackpowersPlugin({
    client: {
      session: {
        get: async ({ path: p }) => ({
          data: p.id === 'child-1' ? { id: 'child-1', parentID: 'parent-1' } : { id: p.id },
        }),
      },
    },
  });

  const cfg = {};
  await v1.config(cfg);
  assert.ok(cfg.skills.paths.some((p) => p.endsWith('skills')));

  const topOut = {
    messages: [{ info: { role: 'user', sessionID: 'top-1' }, parts: [{ type: 'text', text: 'hello' }] }],
  };
  await v1['experimental.chat.messages.transform']({}, topOut);
  assert.equal(topOut.messages[0].parts.length, 2);
  assert.ok(topOut.messages[0].parts[0].text.startsWith(BOOTSTRAP_MARKER));

  // Deduplication on repeat call
  await v1['experimental.chat.messages.transform']({}, topOut);
  assert.equal(topOut.messages[0].parts.length, 2);

  // Child session skipped
  const childOut = {
    messages: [{ info: { role: 'user', sessionID: 'child-1' }, parts: [{ type: 'text', text: 'subtask' }] }],
  };
  await v1['experimental.chat.messages.transform']({}, childOut);
  assert.equal(childOut.messages[0].parts.length, 1);

  // V2 test
  const registeredSkills = [];
  const registeredHooks = new Map();
  await opencodePluginDefault.setup({
    skill: {
      transform: async (fn) => fn({ add: (s) => registeredSkills.push(s) }),
    },
    session: {
      hook: async (name, fn) => registeredHooks.set(name, fn),
      get: async ({ sessionID }) =>
        sessionID === 'v2-child' ? { id: 'v2-child', parentID: 'v2-parent' } : { id: sessionID },
    },
  });

  assert.ok(registeredSkills.some((s) => s.id === 'using-stackpowers'));
  assert.deepEqual([...registeredHooks.keys()].sort(), ['compaction', 'context', 'generate']);

  const v2Event = {
    sessionID: 'v2-top',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'build feature' }] }],
  };
  await registeredHooks.get('context')(v2Event);
  assert.equal(v2Event.messages[0].content.length, 2);
  await registeredHooks.get('compaction')(v2Event);
  assert.equal(v2Event.messages[0].content.length, 2);

  const v2ChildEvent = {
    sessionID: 'v2-child',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'worker task' }] }],
  };
  await registeredHooks.get('generate')(v2ChildEvent);
  assert.equal(v2ChildEvent.messages[0].content.length, 1);
});

test('E22, E01, E15, E18, E28, E10: route-preflight and trigger-lint classify accurately and honestly', () => {
  // E01 trivial edit
  const e01 = runSp(['route-preflight', '--prompt', 'Fix a trivial typo in README comment', '--json']);
  assert.equal(e01.rigor, 'direct');
  assert.equal(e01.deterministic_preflight_only, true);

  // E15 read-only routes
  const e15Explain = runSp(['route-preflight', '--prompt', 'Explain how session-start.mjs works', '--json']);
  assert.equal(e15Explain.route, 'investigation');
  assert.equal(e15Explain.write_allowed, false);
  assert.equal(e15Explain.endpoint, 'explain');

  const e15Review = runSp(['route-preflight', '--prompt', 'Review this PR diff for edge cases', '--json']);
  assert.equal(e15Review.route, 'review-only');
  assert.equal(e15Review.write_allowed, false);
  assert.equal(e15Review.endpoint, 'review');

  // E18 performance without workload/metric -> clarification needed
  const e18 = runSp(['route-preflight', '--prompt', 'Make the search fast and optimize latency', '--json']);
  assert.equal(e18.route, 'performance');
  assert.equal(e18.clarification_needed, true);
  assert.ok(e18.ambiguity_reasons.some((r) => r.includes('E18')));

  // E10 honest host capabilities
  assert.equal(e18.host_capabilities.node.available, true);
  assert.equal(e18.host_capabilities.cursor.available, false);
  assert.equal(e18.host_capabilities.opencode.available, false);
  assert.equal(e18.host_capabilities.background_wake_daemon, false);

  // E28 context-sensitive search-bar routing & E22 synthetic lexical overlap detection
  const scratchRoot = path.join(REPO_ROOT, '.stackpowers', 'runs', `test-route-${Date.now()}`);
  try {
    const dbRepo = path.join(scratchRoot, 'db-repo');
    fs.mkdirSync(dbRepo, { recursive: true });
    fs.writeFileSync(
      path.join(dbRepo, 'package.json'),
      JSON.stringify({ dependencies: { pg: '^8.0.0', 'express-jwt': '^1.0.0' } }),
    );
    const e28Db = runSp(['route-preflight', '--prompt', 'Add a search bar for records', '--repo', dbRepo, '--json']);
    assert.equal(e28Db.rigor, 'engineered');
    assert.ok(e28Db.repo_context.signals.includes('database'));
    assert.ok(e28Db.repo_context.signals.includes('access-control'));

    const plainRepo = path.join(scratchRoot, 'plain-repo');
    fs.mkdirSync(plainRepo, { recursive: true });
    fs.writeFileSync(path.join(plainRepo, 'package.json'), JSON.stringify({ name: 'tiny-ui' }));
    const e28Plain = runSp(['route-preflight', '--prompt', 'Add a search bar for items', '--repo', plainRepo, '--json']);
    assert.equal(e28Plain.rigor, 'verified');

    // E22 synthetic overlapping skill descriptions
    const overlapBundle = path.join(scratchRoot, 'overlap-bundle');
    fs.mkdirSync(path.join(overlapBundle, 'skills', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(overlapBundle, 'skills', 'beta'), { recursive: true });
    fs.writeFileSync(
      path.join(overlapBundle, 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Review code diff for scope creep, regression risks, and missing verification proof.\n---\n',
    );
    fs.writeFileSync(
      path.join(overlapBundle, 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: Review code diff for scope creep, regression risks, and missing verification evidence.\n---\n',
    );
    const lint = lintSkillTriggers({ rootDir: overlapBundle });
    assert.equal(lint.clean, false);
    assert.equal(lint.overlaps[0].code, 'E22');
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
});

test('Hardening: multiline E22 YAML, polite/noun read-only routes, 50% metric, emoji clarification, and OpenCode edge cases', async () => {
  // 1. Multiline YAML description: > E22 overlap
  const scratchRoot = path.join(REPO_ROOT, '.stackpowers', 'runs', `test-hardening-${Date.now()}`);
  try {
    const bundle = path.join(scratchRoot, 'multiline-e22');
    fs.mkdirSync(path.join(bundle, 'skills', 's1'), { recursive: true });
    fs.mkdirSync(path.join(bundle, 'skills', 's2'), { recursive: true });
    fs.writeFileSync(
      path.join(bundle, 'skills', 's1', 'SKILL.md'),
      '---\nname: s1\ndescription: >\n  Debug failing integration tests across distributed services\n  and inspect runtime verification logs.\n---\n',
    );
    fs.writeFileSync(
      path.join(bundle, 'skills', 's2', 'SKILL.md'),
      '---\nname: s2\ndescription: |\n  Debug failing integration tests across distributed services\n  and inspect runtime verification proofs.\n---\n',
    );
    const lint = lintSkillTriggers({ rootDir: bundle });
    assert.equal(lint.clean, false);
    assert.equal(lint.overlaps[0].code, 'E22');
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }

  // 2. Polite read-only and noun 'bug fix' explanation prompts
  const polite = routePreflight({ prompt: 'Can you explain how X works?' });
  assert.equal(polite.route, 'investigation');
  assert.equal(polite.write_allowed, false);

  const nounFix = routePreflight({ prompt: 'explain how the bug fix works' });
  assert.equal(nounFix.route, 'investigation');
  assert.equal(nounFix.write_allowed, false);

  // 3. Percentage metric recognized cleanly
  const perfPct = routePreflight({ prompt: 'make CSV export 50% faster' });
  assert.equal(perfPct.route, 'performance');
  assert.equal(perfPct.clarification_needed, false);

  // 4. Emoji-only / non-alnum prompt forces safe read-only clarification
  const emoji = routePreflight({ prompt: '🔥🔥🔥' });
  assert.equal(emoji.route, 'investigation');
  assert.equal(emoji.write_allowed, false);
  assert.equal(emoji.clarification_needed, true);

  // 5. OpenCode V1 clean part (no stale tool-call fields), parentID: null cached, V2 empty content: []
  let fetchCount = 0;
  const nullParentId = `root-null-${Date.now()}`;
  const fetchNullSession = async (id) => {
    fetchCount++;
    return { data: { id, parentID: null } };
  };
  assert.equal(await isChildSession(fetchNullSession, nullParentId), false);
  assert.equal(await isChildSession(fetchNullSession, nullParentId), false);
  assert.equal(fetchCount, 1, 'parentID: null must be cached after first lookup');

  const v1 = await StackpowersPlugin({
    client: {
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id, parentID: null } }),
      },
    },
  });
  const toolOut = {
    messages: [
      {
        info: { role: 'user', sessionID: `v1-tool-${Date.now()}` },
        parts: [{ id: 'part-99', type: 'tool-call', tool: 'bash', state: { status: 'done' } }],
      },
    ],
  };
  await v1['experimental.chat.messages.transform']({}, toolOut);
  assert.equal(toolOut.messages[0].parts.length, 2);
  assert.deepEqual(Object.keys(toolOut.messages[0].parts[0]).sort(), ['text', 'type']);

  const v2Hooks = new Map();
  await opencodePluginDefault.setup({
    skill: { transform: async () => {} },
    session: {
      hook: async (name, fn) => v2Hooks.set(name, fn),
      get: async ({ sessionID }) => ({ id: sessionID, parentID: null }),
    },
  });
  const emptyV2Event = {
    sessionID: `v2-empty-${Date.now()}`,
    messages: [{ role: 'user', content: [] }],
  };
  await v2Hooks.get('context')(emptyV2Event);
  assert.equal(emptyV2Event.messages[0].content.length, 1);
  assert.ok(emptyV2Event.messages[0].content[0].text.startsWith(BOOTSTRAP_MARKER));
});

test('Iteration 3 hardening: E15 explain/review read-only routes, write conjunctions, whitespace parentID, and V1 empty parts', async () => {
  // 1. Explain prompts for eval/orchestrate/autonomous loop stay read-only investigation
  for (const prompt of [
    'Can you explain how eval works?',
    'explain how orchestrate works',
    'explain how the autonomous loop works',
  ]) {
    const res = routePreflight({ prompt });
    assert.equal(res.route, 'investigation', `Expected investigation for "${prompt}", got ${res.route}`);
    assert.equal(res.write_allowed, false, `Expected write_allowed: false for "${prompt}"`);
  }

  // 2. Review prompts mentioning refactor/bug fix as noun objects stay review-only
  for (const prompt of [
    'could you review the refactor?',
    'review the bug fix',
    'please review this PR',
  ]) {
    const res = routePreflight({ prompt });
    assert.equal(res.route, 'review-only', `Expected review-only for "${prompt}", got ${res.route}`);
    assert.equal(res.write_allowed, false, `Expected write_allowed: false for "${prompt}"`);
  }

  // 3. Explicit write conjunctions (including polite filler) still permit writes
  const politeWrite = routePreflight({ prompt: 'explain how to fix X and please implement it' });
  assert.equal(politeWrite.write_allowed, true);
  const reviewAndFix = routePreflight({ prompt: 'review this PR and fix the edge case' });
  assert.equal(reviewAndFix.write_allowed, true);
  assert.notEqual(reviewAndFix.route, 'review-only');

  // 4. Whitespace-only parentID never falsely caches as child session
  let wsFetches = 0;
  const wsSessionId = `ws-parent-${Date.now()}`;
  const fetchWs = async (id) => {
    wsFetches++;
    return { data: { id, parentID: '   ' } };
  };
  assert.equal(await isChildSession(fetchWs, wsSessionId), false);
  assert.equal(await isChildSession(fetchWs, wsSessionId), false);
  assert.equal(wsFetches, 2, 'Invalid whitespace parentID must not cache isChild: true');

  // 5. OpenCode V1 injects bootstrap even when firstUser.parts is empty []
  const v1 = await StackpowersPlugin({
    client: {
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id, parentID: null } }),
      },
    },
  });
  const emptyV1Out = {
    messages: [{ info: { role: 'user', sessionID: `v1-empty-${Date.now()}` }, parts: [] }],
  };
  await v1['experimental.chat.messages.transform']({}, emptyV1Out);
  assert.equal(emptyV1Out.messages[0].parts.length, 1);
  assert.equal(emptyV1Out.messages[0].parts[0].type, 'text');
  assert.ok(emptyV1Out.messages[0].parts[0].text.startsWith(BOOTSTRAP_MARKER));
});
