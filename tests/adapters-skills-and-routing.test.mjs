// Consolidated domain test suite: adapters-skills-and-routing.test.mjs
// Merged from: m1-hooks-route.test.mjs, m3-adapters.test.mjs, m4-integrations-skills.test.mjs, m5-skills-docs.test.mjs, m6-v0311-adapters-packaging-dx.test.mjs, m-v038-guidance.test.mjs, m-v200-router-edgecases.test.mjs, m-v200-skill-pressure-testing.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import openCodePlugin, {
  BOOTSTRAP_MARKER,
  getBootstrapContent,
  isChildSession,
  StackpowersPlugin as _spImp1_StackpowersPlugin,
  V1_MAPPING,
  V2_MAPPING,
} from '../.opencode/plugins/stackpowers.js';
import { probeHostVersion } from '../evals/live-host-runner.mjs';
import opencodePluginDefault, { StackpowersPlugin } from '../index.js';
import { initContract } from '../tools/lib/contract/init.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { requestDecision } from '../tools/lib/trigger/decision.mjs';
import { inspectPromptAuthority, routePreflight } from '../tools/lib/trigger/preflight.mjs';
import {
  getProbeCachePath,
  lintSkillTriggers,
  parseSkillFrontmatter,
  resolveDirectExecutableFromShim,
} from '../tools/lib/trigger/probe.mjs';
import { verifyCursorMdcFrontmatter } from '../tools/package-release.mjs';

// ============================================================================
// Section: m1-hooks-route.test.mjs
// ============================================================================
{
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

test('P1-2, P2-2, P2-3: plan endpoint, Vietnamese routing, opencode/cursor honesty, and secure probe cache', (t) => {
  // 1. Pure planning prompts -> endpoint: "plan", write_allowed: false, write_boundary: "none" (E15)
  for (const prompt of [
    'Draft an implementation plan for CSV export',
    'Create a plan for adding OAuth',
    'Write a design plan for auth refactor',
    'Write a design plan for CSV export, do not edit any files',
    'Lập kế hoạch triển khai tính năng xuất CSV',
    'ke hoach thiet ke thanh tim kiem',
  ]) {
    const res = routePreflight({ prompt });
    assert.equal(res.endpoint, 'plan', `Expected endpoint=plan for "${prompt}", got ${res.endpoint}`);
    assert.equal(res.write_allowed, false, `Expected write_allowed=false for "${prompt}"`);
    assert.equal(res.write_boundary, 'none', `Expected write_boundary=none for "${prompt}"`);
    assert.equal(res.clarification_needed, false, `Unexpected clarification for "${prompt}"`);
  }

  // Plan + explicit write/implement request still allows writes and does not stay endpoint: "plan"
  for (const prompt of [
    'Draft an implementation plan for CSV export and implement it',
    'Create a plan and then fix the escaping bug',
    'Lập kế hoạch rồi triển khai tính năng xuất CSV',
  ]) {
    const res = routePreflight({ prompt });
    assert.notEqual(res.endpoint, 'plan', `Expected non-plan endpoint for "${prompt}"`);
    assert.equal(res.write_allowed, true, `Expected write_allowed=true for "${prompt}"`);
  }

  // 2. A speed constraint on a new feature is not an optimization task.
  const canonicalVn = routePreflight({
    prompt: 'minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem',
  });
  assert.equal(canonicalVn.route, 'feature');
  assert.deepEqual(canonicalVn.quality_constraints, ['performance']);
  assert.equal(canonicalVn.clarification_needed, true);
  assert.ok(canonicalVn.ambiguity_reasons.some((r) => r.includes('E18')));
  assert.ok(canonicalVn.notes.some((n) => n.includes('E28')));

  const vnPerf = routePreflight({ prompt: 'Tối ưu truy vấn tìm kiếm hiện tại đang chậm' });
  assert.equal(vnPerf.route, 'performance');
  assert.equal(vnPerf.clarification_needed, true);
  assert.ok(vnPerf.ambiguity_reasons.some((r) => r.includes('E18')));

  const vnPerfWithMetric = routePreflight({ prompt: 'Tối ưu truy vấn tìm kiếm dưới 50ms' });
  assert.equal(vnPerfWithMetric.route, 'performance');
  assert.equal(vnPerfWithMetric.clarification_needed, false);

  const vnExplain = routePreflight({ prompt: 'Giải thích cách hoạt động của bin/sp.mjs' });
  assert.equal(vnExplain.route, 'investigation');
  assert.equal(vnExplain.endpoint, 'explain');
  assert.equal(vnExplain.write_allowed, false);

  const vnReview = routePreflight({ prompt: 'Đánh giá PR này giúp mình' });
  assert.equal(vnReview.route, 'review-only');
  assert.equal(vnReview.endpoint, 'review');
  assert.equal(vnReview.write_allowed, false);

  // Vietnamese E28 DB repo escalation
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m1-vn-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const dbRepo = path.join(tmpRoot, 'db-repo');
  fs.mkdirSync(dbRepo, { recursive: true });
  fs.writeFileSync(path.join(dbRepo, 'package.json'), JSON.stringify({ dependencies: { pg: '^8.0.0' } }), 'utf8');
  const vnDbSearch = routePreflight({ prompt: 'Thêm thanh tìm kiếm sản phẩm', repoDir: dbRepo });
  assert.equal(vnDbSearch.rigor, 'engineered');
  assert.ok(vnDbSearch.notes.some((n) => n.includes('E28')));

  // 3. P1-2 & P2-3: opencode & cursor honesty even when binaries exist on PATH
  const fakeBin = path.join(tmpRoot, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const isWin = process.platform === 'win32';
  for (const binName of ['opencode', 'cursor']) {
    const p = path.join(fakeBin, isWin ? `${binName}.cmd` : binName);
    fs.writeFileSync(p, isWin ? '@echo 9.9.9\r\n' : '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
  }
  const fakeEnv = {
    ...process.env,
    SP_DISABLE_PROBE_CACHE: '1',
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
  };
  const ocOut = JSON.parse(
    execFileSync(process.execPath, [SP_CLI, 'route-preflight', '--prompt', 'fix bug', '--host', 'opencode', '--json'], {
      cwd: REPO_ROOT,
      env: fakeEnv,
      encoding: 'utf8',
    }),
  );
  assert.equal(ocOut.host_capabilities.opencode.status, 'unverified-live');
  assert.equal(ocOut.host_capabilities.opencode.available, false);
  assert.equal(ocOut.host_capabilities.opencode.binary_available, true);
  assert.equal(ocOut.host_capabilities.opencode.adapter_verified, false);

  const curOut = JSON.parse(
    execFileSync(process.execPath, [SP_CLI, 'route-preflight', '--prompt', 'fix bug', '--host', 'cursor', '--json'], {
      cwd: REPO_ROOT,
      env: fakeEnv,
      encoding: 'utf8',
    }),
  );
  assert.equal(curOut.host_capabilities.cursor.status, 'unsupported');
  assert.equal(curOut.host_capabilities.cursor.available, false);
  assert.equal(curOut.host_capabilities.cursor.binary_detected, true);

  // 4. P2-2: probe cache lives outside flat os.tmpdir() and refuses non-regular/symlink cache targets
  const defaultCachePath = getProbeCachePath();
  assert.notEqual(path.dirname(defaultCachePath), path.resolve(os.tmpdir()));

  const poisonedDir = path.join(tmpRoot, 'cache-guard');
  fs.mkdirSync(poisonedDir, { recursive: true });
  const poisonedTarget = path.join(tmpRoot, 'victim.txt');
  fs.writeFileSync(poisonedTarget, 'DO_NOT_OVERWRITE', 'utf8');
  const cacheFile = path.join(poisonedDir, 'probe-cache-v1.json');
  let symlinkTested = false;
  try {
    fs.symlinkSync(poisonedTarget, cacheFile);
    symlinkTested = true;
  } catch {
    // Fallback on Windows environments without symlink privileges: directory at target path
    fs.mkdirSync(cacheFile);
  }
  execFileSync(process.execPath, [SP_CLI, 'route-preflight', '--prompt', 'explain auth', '--json'], {
    cwd: REPO_ROOT,
    env: { ...process.env, SP_PROBE_CACHE_DIR: poisonedDir, SP_DISABLE_PROBE_CACHE: '0' },
    encoding: 'utf8',
  });
  if (symlinkTested) {
    assert.equal(fs.lstatSync(cacheFile).isSymbolicLink(), true, 'Symlink cache target must not be replaced');
    assert.equal(fs.readFileSync(poisonedTarget, 'utf8'), 'DO_NOT_OVERWRITE', 'Symlink target must remain untouched');
  } else {
    assert.equal(fs.lstatSync(cacheFile).isDirectory(), true, 'Non-file cache target must not be replaced');
  }
});
}

// ============================================================================
// Section: m3-adapters.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function listMarkdownFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const raw = m[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '');
    if (
      !raw ||
      raw.startsWith('#') ||
      raw.startsWith('http://') ||
      raw.startsWith('https://') ||
      raw.startsWith('mailto:')
    ) {
      continue;
    }
    const withoutHash = raw.split('#')[0];
    if (withoutHash) links.push(withoutHash);
  }
  return links;
}

function resolveHostBinary(name) {
  const candidates = [];
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (name === 'claude' && home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
    }
    if (name === 'agy' && localAppData) {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      );
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function makeTempBundleCopy(label) {
  const runsDir = path.join(REPO_ROOT, '.stackpowers', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(runsDir, `m3-adapters-${label}-`));
  const copyItems = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'package.json',
    'plugin.json',
    'hooks.json',
    'index.js',
    'assets',
    'rules',
    '.claude-plugin',
    'hooks',
    '.codex-plugin',
    '.agents',
    '.opencode',
    'skills',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of copyItems) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(tmpDir, item), { recursive: true });
  }
  return tmpDir;
}

test('M3.2 playbooks exist, resolve all links, and do not duplicate using-stackpowers SKILL.md prose', () => {
  const entrypoint = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'), 'utf8');
  const entrypointSnippet = entrypoint.split(/\r?\n/).slice(12, 22).join('\n').trim();
  assert.ok(entrypointSnippet.length > 40);

  const requiredPlaybooks = [
    { file: 'checkpoint-resume.md', pattern: /sp\s+checkpoint|checkpoint/i },
    { file: 'model-routing.md', pattern: /sp\s+budget/i },
    { file: 'execution-routing.md', pattern: /sp\s+route-preflight/i },
  ];

  for (const item of requiredPlaybooks) {
    const abs = path.join(REPO_ROOT, 'playbooks', item.file);
    assert.equal(fs.existsSync(abs), true, `Missing playbooks/${item.file}`);
    const text = fs.readFileSync(abs, 'utf8');
    assert.ok(text.trim().length > 200, `Playbook ${item.file} unexpectedly short`);
    assert.match(text, item.pattern);
    assert.match(text, /when|if|condition|step/i);
    assert.equal(text.includes(entrypointSnippet), false, `Playbook ${item.file} duplicates SKILL.md prose`);
  }

  for (const mdFile of listMarkdownFilesRecursive(path.join(REPO_ROOT, 'playbooks'))) {
    for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
      const resolved = path.resolve(path.dirname(mdFile), link);
      assert.equal(resolved.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${link}`);
      assert.equal(fs.existsSync(resolved), true, `Broken markdown link in ${mdFile}: ${link}`);
    }
  }
});

test('adapters/MATRIX.md and per-host READMEs enforce E10 line-level honesty and cover all 8 mapping areas', () => {
  const matrixPath = path.join(REPO_ROOT, 'adapters', 'MATRIX.md');
  assert.equal(fs.existsSync(matrixPath), true, 'Missing adapters/MATRIX.md');
  const matrixText = fs.readFileSync(matrixPath, 'utf8');

  assert.match(matrixText, /claude.*manifest-and-hook-validated/i);
  assert.match(matrixText, /agy.*manifest-and-hook-validated.*unverified-live/i);
  assert.match(matrixText, /codex.*manifest-and-hook-validated.*unverified-live/i);
  assert.match(matrixText, /opencode.*unverified-live/i);
  assert.match(matrixText, /cursor.*unsupported/i);

  const matrixLines = matrixText.split(/\r?\n/);
  const opencodeLines = matrixLines.filter((l) => /opencode/i.test(l));
  const cursorLines = matrixLines.filter((l) => /cursor/i.test(l));
  assert.ok(opencodeLines.length >= 1);
  assert.ok(cursorLines.length >= 1);

  for (const line of opencodeLines) {
    if (/\blive-tested\b|\bverified-live\b/i.test(line)) {
      assert.match(line, /unverified-live/i, `Honesty violation on opencode line: ${line}`);
    }
  }
  for (const line of cursorLines) {
    if (/\blive-tested\b|\bverified-live\b/i.test(line)) {
      assert.match(line, /unverified/i, `Honesty violation on cursor line: ${line}`);
    }
  }

  const hosts = ['claude', 'agy', 'codex', 'opencode', 'cursor'];
  for (const host of hosts) {
    const readmePath = path.join(REPO_ROOT, 'adapters', host, 'README.md');
    assert.equal(fs.existsSync(readmePath), true, `Missing adapters/${host}/README.md`);
    for (const forbidden of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'adapters', host, forbidden)), false);
    }
  }

  const adapterMdFiles = listMarkdownFilesRecursive(path.join(REPO_ROOT, 'adapters'));
  for (const mdFile of adapterMdFiles) {
    for (const link of extractRelativeMarkdownLinks(fs.readFileSync(mdFile, 'utf8'))) {
      const resolved = path.resolve(path.dirname(mdFile), link);
      assert.equal(resolved.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${link}`);
      assert.equal(fs.existsSync(resolved), true, `Broken markdown link in ${mdFile}: ${link}`);
    }
  }

  const combined = adapterMdFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n').toLowerCase();
  for (const dim of ['discovery', 'launch', 'model', 'worktree', 'checkpoint', 'verification', 'ci', 'wakeup']) {
    const ok = dim === 'ci' ? /\bci\b/.test(combined) : combined.includes(dim);
    assert.equal(ok, true, `adapters/ docs missing mapping dimension "${dim}"`);
  }
});

test('E10 CLI behavior honestly blocks cursor and opencode semantic routing and flags missing wake daemon', () => {
  const cursorBudget = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--host', 'cursor', '--json']);
  assert.equal(cursorBudget.status, 2);
  assert.equal(cursorBudget.json?.status, 'BLOCKED');
  assert.equal(cursorBudget.json?.unsupported, true);
  assert.equal(cursorBudget.json?.tier, null);

  const cursorToolBudget = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'cursor', '--json']);
  assert.equal(cursorToolBudget.status, 2);
  assert.equal(cursorToolBudget.json?.status, 'BLOCKED');
  assert.equal(cursorToolBudget.json?.unsupported, true);
  assert.equal(cursorToolBudget.json?.tier, null);

  const escalateHigh = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate', '--json']);
  assert.equal(escalateHigh.status, 0);
  assert.equal(escalateHigh.json?.tier, 'T4');

  const escalateLow = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'low', '--escalate', '--json']);
  assert.equal(escalateLow.status, 0);
  assert.equal(escalateLow.json?.tier, 'T1');

  const opencodeSemantic = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'med', '--host', 'opencode', '--json']);
  assert.equal(opencodeSemantic.status, 2);
  assert.equal(opencodeSemantic.json?.status, 'BLOCKED');
  assert.equal(opencodeSemantic.json?.host_status, 'unverified-live');
  assert.equal(opencodeSemantic.json?.tier, null);

  const opencodeTool = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'opencode', '--json']);
  assert.equal(opencodeTool.status, 0);
  assert.equal(opencodeTool.json?.tier, 'T0');
  assert.equal(opencodeTool.json?.host_status, 'unverified-live');

  const opencodePreflight = runSp(['route-preflight', '--prompt', 'fix bug', '--host', 'opencode', '--json']);
  assert.equal(opencodePreflight.status, 0);
  assert.equal(opencodePreflight.json?.host_capabilities?.opencode?.available, false);
  assert.equal(opencodePreflight.json?.host_capabilities?.opencode?.status, 'unverified-live');

  const codexWake = runSp(['route-preflight', '--prompt', 'run unattended overnight loop', '--host', 'codex', '--json']);
  assert.equal(codexWake.status, 0);
  assert.equal(codexWake.json?.clarification_needed, true);
  assert.equal(codexWake.json?.host_capabilities?.background_wake_daemon, false);
});

test('registry/capabilities.json and UPSTREAM.md register all M3 capabilities cleanly', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(reg.capabilities.length >= 99);

  const ids = new Set();
  let roleCount = 0;
  for (const cap of reg.capabilities) {
    assert.equal(ids.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    ids.add(cap.id);
    if (cap.kind === 'role') roleCount++;
    assert.equal(fs.existsSync(path.join(REPO_ROOT, cap.path)), true, `Missing path for ${cap.id}: ${cap.path}`);
  }
  assert.equal(roleCount, 7);

  for (const expectedId of [
    'checkpoint-engine',
    'context-compiler',
    'budget-router',
    'checkpoint-resume',
    'model-routing',
    'execution-routing',
    'adapter-claude',
    'adapter-agy',
    'adapter-codex',
    'adapter-opencode',
    'adapter-matrix',
    'adapter-cursor',
    'checkpoint',
    'session-pickup',
    'recall',
    'guard-context',
    'budget-management',
  ]) {
    assert.equal(ids.has(expectedId), true, `Missing M3 capability in registry: ${expectedId}`);
  }

  const upstream = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
  assert.match(upstream, /###\s+4\.4\s+M3\s+Context/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
});

test('Negative packaging controls: missing adapter path or broken playbook link fails sp validate (E23)', (t) => {
  const tmpDir = makeTempBundleCopy('neg-e23');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.rmSync(path.join(tmpDir, 'adapters', 'claude', 'README.md'));
  const pbPath = path.join(tmpDir, 'playbooks', 'checkpoint-resume.md');
  fs.appendFileSync(pbPath, '\n- [Broken Target](../does-not-exist.md)\n');

  const res = runSp(['validate', '--root', tmpDir, '--json']);
  assert.equal(res.status, 1);
  const codes = new Set((res.json?.errors || []).map((e) => e.code));
  assert.equal(codes.has('E23_BROKEN_CAPABILITY_PATH'), true);
  assert.equal(codes.has('E23_BROKEN_MD_LINK'), true);
});

test('Strict sp validate and live host validators (claude, agy) pass on repository root', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
  const spStrict = runSp(['validate', '--strict', '--json']);
  assert.equal(spStrict.status, 0, spStrict.stdout + spStrict.stderr);
  assert.equal(spStrict.json?.valid, true);
  assert.deepEqual(spStrict.json?.errors, []);
  assert.deepEqual(spStrict.json?.warnings, []);
  assert.ok((spStrict.json?.capabilitiesCount ?? 0) >= 99);

  const claudeBin = resolveHostBinary('claude');
  const claudeOut = execFileSync(claudeBin, ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', '.'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const claudeJson = JSON.parse(claudeOut);
  assert.equal(claudeJson.success, true);

  const agyBin = resolveHostBinary('agy');
  const useCmd = process.platform === 'win32' && !agyBin.toLowerCase().endsWith('.exe');
  const agyOut = execFileSync(
    useCmd ? 'cmd.exe' : agyBin,
    useCmd
      ? ['/c', agyBin, 'plugin', 'validate', '--json', '.']
      : ['plugin', 'validate', '--json', '.'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const agyJson = JSON.parse(agyOut);
  assert.equal(agyJson.name, 'stackpowers');
});
}

// ============================================================================
// Section: m4-integrations-skills.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const raw = m[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '');
    if (
      !raw ||
      raw.startsWith('#') ||
      raw.startsWith('http://') ||
      raw.startsWith('https://') ||
      raw.startsWith('mailto:')
    ) {
      continue;
    }
    const withoutHash = raw.split('#')[0];
    if (withoutHash) links.push(withoutHash);
  }
  return links;
}

function resolveHostBinary(name) {
  const candidates = [];
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (name === 'claude' && home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
    }
    if (name === 'agy' && localAppData) {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      );
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function makeTempGitRepo(t, label = 'repo') {
  const runsDir = path.join(REPO_ROOT, '.stackpowers', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(runsDir, `m4-int-skills-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Worker'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Integration Repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('M4 skills (orchestrate-program, finish-work) have strict 2-key frontmatter, E22 trigger-lint cleanliness, and valid links', () => {
  for (const skillName of ['orchestrate-program', 'finish-work']) {
    const skillPath = path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `Missing skill file: ${skillPath}`);

    const text = fs.readFileSync(skillPath, 'utf8');
    const parsed = parseSkillFrontmatter(text);
    assert.equal(parsed.hasFrontmatter, true, `${skillName}: missing YAML frontmatter`);
    assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
    assert.equal(parsed.frontmatter.name, skillName);
    assert.ok(String(parsed.frontmatter.description || '').trim().length > 20);
    assert.ok(parsed.body.trim().length > 80);

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(skillPath), link);
      assert.equal(fs.existsSync(target), true, `${skillName}: broken markdown link "${link}"`);
    }
  }

  const lint = lintSkillTriggers({ rootDir: REPO_ROOT });
  assert.equal(lint.clean, true, `Trigger lint overlaps: ${JSON.stringify(lint.overlaps)}`);
  assert.deepEqual(lint.overlaps, []);
  assert.ok(lint.checkedSkills >= 8);
});

test('M4 playbooks follow conventions, avoid SKILL.md prose duplication and invalid CLI subcommands, and resolve links', () => {
  const entrypointPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md');
  const entrypointSnippet = fs.readFileSync(entrypointPath, 'utf8')
    .split(/\r?\n/)
    .slice(12, 22)
    .join('\n')
    .trim();
  assert.ok(entrypointSnippet.length > 40);

  const m4Playbooks = [
    'ship-pr-stack.md',
    'routes.md',
  ];

  for (const fileName of m4Playbooks) {
    const pbPath = path.join(REPO_ROOT, 'playbooks', fileName);
    assert.equal(fs.existsSync(pbPath), true, `Missing playbook: playbooks/${fileName}`);
    const text = fs.readFileSync(pbPath, 'utf8');
    assert.ok(text.trim().length > 80, `${fileName}: body too short`);
    assert.equal(
      text.includes(entrypointSnippet),
      false,
      `${fileName}: duplicates lines 13-22 of using-stackpowers/SKILL.md`,
    );
    assert.doesNotMatch(
      text,
      /\bsp\s+integration\s+ship(?!-stack)\b/i,
      `${fileName}: references non-existent "sp integration ship" command`,
    );

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(pbPath), link);
      assert.equal(fs.existsSync(target), true, `${fileName}: broken markdown link "${link}"`);
    }
  }

  const shipStackText = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'ship-pr-stack.md'), 'utf8');
  assert.match(shipStackText, /sp\s+integration|git|authority/i);

  const routesText = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'routes.md'), 'utf8');
  assert.match(routesText, /program-orchestration/i);
  assert.match(routesText, /pr-finishing/i);
  assert.match(routesText, /autonomous-run/i);
  assert.match(routesText, /E10/);
});

test('Optional integrations docs cover retained forge/browser guides, remove prose-only stubs, enforce read-only/unavailable rules, and resolve links', () => {
  const integrationsDir = path.join(REPO_ROOT, 'integrations');
  assert.equal(fs.existsSync(integrationsDir), true, 'Missing integrations/ directory');

  const expectedFiles = [
    'README.md',
    'forge-github-gitlab.md',
    'browser-playwright.md',
  ];
  const deletedStubs = [
    'code-intelligence.md',
    'issue-tracker-linear.md',
    'observability.md',
    'database.md',
    'documentation-knowledge.md',
  ];

  for (const removed of deletedStubs) {
    assert.equal(fs.existsSync(path.join(integrationsDir, removed)), false, `Deleted stub must stay absent: integrations/${removed}`);
  }

  let combined = '';
  for (const fileName of expectedFiles) {
    const filePath = path.join(integrationsDir, fileName);
    assert.equal(fs.existsSync(filePath), true, `Missing integration doc: integrations/${fileName}`);
    const text = fs.readFileSync(filePath, 'utf8');
    assert.ok(text.trim().length > 80, `integrations/${fileName} is unexpectedly short`);
    combined += `\n${text}`;

    for (const link of extractRelativeMarkdownLinks(text)) {
      const target = path.resolve(path.dirname(filePath), link);
      assert.equal(fs.existsSync(target), true, `integrations/${fileName}: broken link "${link}"`);
    }
  }

  for (const pattern of [
    /github|gitlab|forge/i,
    /playwright|browser/i,
    /optional/i,
    /authoriz/i,
    /read-only/i,
    /"unavailable"/,
  ]) {
    assert.match(combined, pattern, `integrations/*.md combined text missing pattern ${pattern}`);
  }
});

test('registry/capabilities.json and UPSTREAM.md register retained M4 skills, playbooks, tools, shipping, and integrations', () => {
  const requiredFields = ['id', 'kind', 'path', 'routes', 'rigor_min', 'executor', 'upstream_source', 'upstream_decision'];
  const validKinds = new Set([
    'meta',
    'skill',
    'playbook',
    'principle',
    'lens',
    'role',
    'reference',
    'tool',
    'hook',
    'adapter',
    'integration',
  ]);
  const validRigors = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
  const validExecutors = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
  const validDecisions = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);

  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(typeof reg.version === 'string' && reg.version.length > 0);
  assert.ok(Array.isArray(reg.capabilities) && reg.capabilities.length >= 123);

  const byId = new Map();
  for (const cap of reg.capabilities) {
    assert.equal(byId.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    byId.set(cap.id, cap);
    for (const field of requiredFields) {
      assert.ok(cap[field] !== undefined && cap[field] !== null && cap[field] !== '', `${cap.id}: missing ${field}`);
    }
    assert.match(cap.id, /^[a-z0-9][a-z0-9._-]*$/);
    assert.equal(validKinds.has(cap.kind), true, `${cap.id}: invalid kind ${cap.kind}`);
    assert.equal(validRigors.has(cap.rigor_min), true, `${cap.id}: invalid rigor_min ${cap.rigor_min}`);
    assert.equal(validExecutors.has(cap.executor), true, `${cap.id}: invalid executor ${cap.executor}`);
    assert.equal(validDecisions.has(cap.upstream_decision), true, `${cap.id}: invalid upstream_decision ${cap.upstream_decision}`);
    assert.ok(Array.isArray(cap.routes) && cap.routes.length >= 1, `${cap.id}: routes must be non-empty`);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, cap.path)), true, `${cap.id}: missing path ${cap.path}`);
  }

  for (const removedId of [
    'task-graph',
    'integration-code-intel',
    'integration-tracker',
    'integration-observability',
    'integration-database',
    'integration-docs',
  ]) {
    assert.equal(byId.has(removedId), false, `Deleted capability must be absent from registry: ${removedId}`);
  }

  const expectedEntries = [
    ['orchestrate-program', 'skill', 'skills/orchestrate-program/SKILL.md'],
    ['finish-work', 'skill', 'skills/finish-work/SKILL.md'],
    ['ship-pr-stack', 'playbook', 'playbooks/ship-pr-stack.md'],
    ['route-program-orchestration', 'playbook', 'playbooks/routes.md'],
    ['route-pr-finishing', 'playbook', 'playbooks/routes.md'],
    ['route-autonomous-run', 'playbook', 'playbooks/routes.md'],
    ['integration-engine', 'tool', 'tools/lib/integration/merge-eligibility.mjs'],
    ['verification-before-completion', 'reference', 'skills/finish-work/SKILL.md'],
    ['ship-pr', 'reference', 'skills/finish-work/SKILL.md'],
    ['ship-stack', 'reference', 'playbooks/ship-pr-stack.md'],
    ['post-merge-audit', 'reference', 'skills/finish-work/SKILL.md'],
    ['integration-forge', 'integration', 'integrations/forge-github-gitlab.md'],
    ['integration-browser', 'integration', 'integrations/browser-playwright.md'],
    ['integrations-overview', 'reference', 'integrations/README.md'],
  ];

  for (const [id, kind, relPath] of expectedEntries) {
    const entry = byId.get(id);
    assert.ok(entry, `Missing M4 capability in registry/capabilities.json: ${id}`);
    assert.equal(entry.kind, kind, `${id}: expected kind=${kind}, got ${entry.kind}`);
    assert.equal(entry.path, relPath, `${id}: expected path=${relPath}, got ${entry.path}`);
  }

  const upstreamPath = path.join(REPO_ROOT, 'UPSTREAM.md');
  const upstream = fs.readFileSync(upstreamPath, 'utf8');
  assert.match(upstream, /###\s+4\.5\s+M4\s+/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
  for (const link of extractRelativeMarkdownLinks(upstream)) {
    const target = path.resolve(path.dirname(upstreamPath), link);
    assert.equal(fs.existsSync(target), true, `UPSTREAM.md: broken link "${link}"`);
  }
});

test('E10 fallback tests: missing wake daemon triggers clarification and missing CI/remote returns BLOCKED exit 2', (t) => {
  const preflight = runSp(['route-preflight', '--prompt', 'run unattended overnight', '--json']);
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(preflight.json?.route, 'autonomous-run');
  assert.equal(preflight.json?.clarification_needed, true);
  assert.equal(preflight.json?.host_capabilities?.background_wake_daemon, false);
  assert.equal(preflight.json?.trigger_lint?.clean, true);

  const repoDir = makeTempGitRepo(t, 'no-remote');
  const checkRes = runSp([
    'integration',
    'check',
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--endpoint',
    'merge-ready',
    '--json',
  ]);
  assert.equal(checkRes.status, 2, checkRes.stdout + checkRes.stderr);
  assert.equal(checkRes.json?.status, 'BLOCKED');
  assert.equal(checkRes.json?.blocked, true);
  assert.equal(checkRes.json?.has_remote, false);
  assert.equal(checkRes.json?.ci_status, 'unavailable');
});

test('Strict sp validate and host validators (claude, agy) pass after M4.2 additions', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
  const spStrict = runSp(['validate', '--strict', '--json']);
  assert.equal(spStrict.status, 0, spStrict.stdout + spStrict.stderr);
  assert.equal(spStrict.json?.valid, true);
  assert.deepEqual(spStrict.json?.errors, []);
  assert.deepEqual(spStrict.json?.warnings, []);
  assert.ok((spStrict.json?.skillsCount ?? 0) >= 8);
  assert.ok((spStrict.json?.capabilitiesCount ?? 0) >= 123);

  const claudeBin = resolveHostBinary('claude');
  const claudeOut = execFileSync(claudeBin, ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', '.'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const claudeJson = JSON.parse(claudeOut);
  assert.equal(claudeJson.success, true);

  const agyBin = resolveHostBinary('agy');
  const useCmd = process.platform === 'win32' && !agyBin.toLowerCase().endsWith('.exe');
  const agyOut = execFileSync(
    useCmd ? 'cmd.exe' : agyBin,
    useCmd
      ? ['/c', agyBin, 'plugin', 'validate', '--json', '.']
      : ['plugin', 'validate', '--json', '.'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const agyJson = JSON.parse(agyOut);
  assert.equal(agyJson.name, 'stackpowers');
});
}

// ============================================================================
// Section: m5-skills-docs.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const IMPROVEMENT_CAPABILITIES = [
  'correct',
  'automate',
  'write-skill',
  'evaluate-skill',
  'evaluate-agents',
  'optimize-workflow',
  'reflect',
  'hillclimb',
];

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function listMarkdownFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

function extractMarkdownLinksWithAnchors(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const rawInner = m[1].trim();
    const angleMatch = rawInner.match(/^<([^>]+)>/);
    const raw = angleMatch ? angleMatch[1].trim() : rawInner.split(/\s+/)[0];
    if (!raw || /^(https?:|mailto:)/i.test(raw)) continue;
    const hashIdx = raw.indexOf('#');
    if (hashIdx === 0) {
      links.push({ filePart: '', anchor: raw.slice(1) });
    } else if (hashIdx > 0) {
      links.push({ filePart: raw.slice(0, hashIdx), anchor: raw.slice(hashIdx + 1) });
    } else {
      links.push({ filePart: raw, anchor: '' });
    }
  }
  return links;
}

function extractHeadingSlugs(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (!m) continue;
    const base = m[1]
      .trim()
      .toLowerCase()
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-');
    if (!base) continue;
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

test('skills/improve-workflow/SKILL.md has 2-key frontmatter, all 8 improvement capabilities, valid links, and E22 clean triggers', () => {
  const skillPath = path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true, 'Missing skills/improve-workflow/SKILL.md');

  const text = fs.readFileSync(skillPath, 'utf8');
  const parsed = parseSkillFrontmatter(text);
  assert.equal(parsed.hasFrontmatter, true, 'Missing YAML frontmatter');
  assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
  assert.equal(parsed.frontmatter.name, 'improve-workflow');
  assert.ok(parsed.frontmatter.description.trim().length > 20);
  assert.ok(parsed.body.trim().length > 100);

  for (const cap of IMPROVEMENT_CAPABILITIES) {
    assert.equal(
      text.includes(cap),
      true,
      `skills/improve-workflow/SKILL.md must document improvement capability "${cap}"`,
    );
  }

  for (const { filePart } of extractMarkdownLinksWithAnchors(text)) {
    if (!filePart) continue;
    const target = path.resolve(path.dirname(skillPath), filePart);
    assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in SKILL.md: ${filePart}`);
    assert.equal(fs.existsSync(target), true, `Broken link in improve-workflow/SKILL.md: ${filePart}`);
  }

  const lint = lintSkillTriggers({ rootDir: REPO_ROOT });
  assert.equal(lint.checkedSkills, 9);
  assert.deepEqual(lint.overlaps, []);
  assert.equal(lint.clean, true);
});

test('sp route-preflight classifies workflow-eval prompts cleanly', () => {
  const res = runSp(['route-preflight', '--prompt', 'evaluate skill and hillclimb workflow', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json?.route, 'workflow-eval');
  assert.equal(res.json?.rigor, 'engineered');
  assert.equal(res.json?.write_boundary, 'eval-artifacts-only');
  assert.equal(res.json?.endpoint, 'accepted');
  assert.equal(res.json?.trigger_lint?.clean, true);
});

test('M5 playbooks (evaluate-workflow.md, routes.md) exist, avoid prose duplication, and resolve all links', () => {
  const entrypointPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md');
  const entrypointSnippet = fs.readFileSync(entrypointPath, 'utf8')
    .split(/\r?\n/)
    .slice(12, 22)
    .join('\n')
    .trim();
  assert.ok(entrypointSnippet.length > 40);

  for (const fileName of ['evaluate-workflow.md', 'routes.md']) {
    const pbPath = path.join(REPO_ROOT, 'playbooks', fileName);
    assert.equal(fs.existsSync(pbPath), true, `Missing playbooks/${fileName}`);
    const text = fs.readFileSync(pbPath, 'utf8');
    assert.ok(text.trim().length > 80, `playbooks/${fileName} too short`);
    assert.equal(
      text.includes(entrypointSnippet),
      false,
      `playbooks/${fileName} duplicates lines 13-22 of using-stackpowers/SKILL.md`,
    );
    if (fileName === 'evaluate-workflow.md') {
      assert.match(text, /sp\s+eval/i);
    } else {
      assert.match(text, /workflow-eval/i);
    }

    for (const { filePart } of extractMarkdownLinksWithAnchors(text)) {
      if (!filePart) continue;
      const target = path.resolve(path.dirname(pbPath), filePart);
      assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in ${fileName}: ${filePart}`);
      assert.equal(fs.existsSync(target), true, `Broken link in playbooks/${fileName}: ${filePart}`);
    }
  }
});

test('E23: published counts and CLI rows match the catalog and built-in help', () => {
  const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  const readme = read('README.md');
  const architecture = read('docs/architecture.md');
  const cli = read('docs/cli-reference.md');
  const registry = JSON.parse(read('registry/capabilities.json'));
  const catalogTools = new Set(registry.capabilities.filter((entry) => entry.kind === 'tool').map((entry) => entry.path));
  const shippedTools = ['bin', 'tools', 'tools/lib'].flatMap((dir) =>
    fs.readdirSync(path.join(REPO_ROOT, dir)).filter((name) => name.endsWith('.mjs')).map((name) => dir + '/' + name));
  assert.deepEqual(shippedTools.filter((file) => !catalogTools.has(file)), [], 'Unregistered tool modules');
  const playbooks = listMarkdownFilesRecursive(path.join(REPO_ROOT, 'playbooks')).length;
  const groups = new Set([...execFileSync(process.execPath, [SP_CLI, '--help'], { encoding: 'utf8' }).matchAll(/^  ([a-z-]+)\b/gm)].map((m) => m[1]));
  const documented = [...cli.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  assert.ok(groups.size > 0);
  assert.deepEqual(documented.sort(), [...groups].sort());
  assert.ok(cli.includes('Command Groups (' + groups.size + ')'));
  assert.ok(readme.includes(groups.size + ' command groups'));
  assert.ok(readme.includes(registry.capabilities.length + ' entries in'));
  for (const page of [readme, architecture]) assert.ok(page.includes(playbooks + ' playbooks'));
});

test('docs/*.md and CHANGELOG.md cover the package version with zero broken relative links or anchors', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
  assert.equal(fs.existsSync(changelogPath), true, 'Missing CHANGELOG.md');
  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  assert.equal(changelogText.includes(pkg.version), true, `CHANGELOG.md missing version ${pkg.version}`);

  const docsDir = path.join(REPO_ROOT, 'docs');
  assert.equal(fs.existsSync(docsDir), true, 'Missing docs/ directory');
  const docFiles = listMarkdownFilesRecursive(docsDir);
  assert.ok(docFiles.length >= 1, 'Expected at least 1 markdown file in docs/');

  for (const mdFile of [changelogPath, ...docFiles]) {
    const text = fs.readFileSync(mdFile, 'utf8');
    for (const { filePart, anchor } of extractMarkdownLinksWithAnchors(text)) {
      const target = filePart ? path.resolve(path.dirname(mdFile), filePart) : mdFile;
      assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in ${mdFile}: ${filePart}`);
      assert.equal(fs.existsSync(target), true, `Broken link in ${mdFile}: ${filePart}`);
      if (anchor && target.endsWith('.md')) {
        const slugs = extractHeadingSlugs(fs.readFileSync(target, 'utf8'));
        assert.equal(slugs.has(anchor.toLowerCase()), true, `Broken #anchor "${anchor}" in ${mdFile} -> ${target}`);
      }
    }
  }
});

test('registry/capabilities.json and UPSTREAM.md register all M5 capabilities cleanly against canonical catalog rules', () => {
  const requiredFields = ['id', 'kind', 'path', 'routes', 'rigor_min', 'executor', 'upstream_source', 'upstream_decision'];
  const validKinds = new Set([
    'meta',
    'skill',
    'playbook',
    'principle',
    'lens',
    'role',
    'reference',
    'tool',
    'hook',
    'adapter',
    'integration',
  ]);
  const validRigors = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
  const validExecutors = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
  const validDecisions = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);

  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(typeof reg.version === 'string' && reg.version.length > 0);
  assert.ok(Array.isArray(reg.capabilities) && reg.capabilities.length >= 137);

  const byId = new Map();
  let roleCount = 0;
  for (const cap of reg.capabilities) {
    assert.equal(byId.has(cap.id), false, `Duplicate capability id: ${cap.id}`);
    byId.set(cap.id, cap);
    if (cap.kind === 'role') roleCount++;
    for (const field of requiredFields) {
      assert.ok(cap[field] !== undefined && cap[field] !== null && cap[field] !== '', `${cap.id}: missing ${field}`);
    }
    assert.match(cap.id, /^[a-z0-9][a-z0-9._-]*$/);
    assert.equal(validKinds.has(cap.kind), true, `${cap.id}: invalid kind ${cap.kind}`);
    assert.equal(validRigors.has(cap.rigor_min), true, `${cap.id}: invalid rigor_min ${cap.rigor_min}`);
    assert.equal(validExecutors.has(cap.executor), true, `${cap.id}: invalid executor ${cap.executor}`);
    assert.equal(validDecisions.has(cap.upstream_decision), true, `${cap.id}: invalid upstream_decision ${cap.upstream_decision}`);
    assert.ok(Array.isArray(cap.routes) && cap.routes.length >= 1, `${cap.id}: routes must be non-empty`);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, cap.path)), true, `${cap.id}: missing path ${cap.path}`);
  }
  assert.ok(roleCount <= 7, `roleCount exceeded 7: ${roleCount}`);

  const expectedM5 = [
    ['improve-workflow', 'skill', 'skills/improve-workflow/SKILL.md'],
    ...IMPROVEMENT_CAPABILITIES.map((id) => [id, 'reference', 'skills/improve-workflow/SKILL.md']),
    ['evaluate-workflow', 'playbook', 'playbooks/evaluate-workflow.md'],
    ['route-workflow-eval', 'playbook', 'playbooks/routes.md'],
    ['eval-runner', 'tool', 'tools/lib/eval-runner.mjs'],
    ['package-release', 'tool', 'tools/package-release.mjs'],
    ['archive-release', 'tool', 'tools/archive-release.mjs'],
  ];

  for (const [id, kind, relPath] of expectedM5) {
    const entry = byId.get(id);
    assert.ok(entry, `Missing M5 capability in registry/capabilities.json: ${id}`);
    assert.equal(entry.kind, kind, `${id}: expected kind=${kind}, got ${entry.kind}`);
    assert.equal(entry.path, relPath, `${id}: expected path=${relPath}, got ${entry.path}`);
    assert.equal(entry.routes.includes('workflow-eval'), true, `${id}: must include workflow-eval route`);
  }

  const upstreamPath = path.join(REPO_ROOT, 'UPSTREAM.md');
  const upstream = fs.readFileSync(upstreamPath, 'utf8');
  assert.equal(/(?:[a-z]:[\\/]Users[\\/]|\/(?:home|Users)\/)[^\\/\s]+[\\/]/i.test(upstream), false,
    'Bundled provenance must not expose a contributor home directory');
  assert.match(upstream, /###\s+4\.6\s+M5\s+/i);
  assert.doesNotMatch(upstream, /\b(?:TBD|TODO)\b/i);
  for (const { filePart } of extractMarkdownLinksWithAnchors(upstream)) {
    if (!filePart) continue;
    const target = path.resolve(path.dirname(upstreamPath), filePart);
    assert.equal(target.startsWith(REPO_ROOT), true, `Escaped repo root in UPSTREAM.md: ${filePart}`);
    assert.equal(fs.existsSync(target), true, `Broken link in UPSTREAM.md: ${filePart}`);
  }
});

test('sp validate --strict --json passes with zero errors, zero warnings, 9 skills, and >= 137 capabilities', () => {
  const res = runSp(['validate', '--strict', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json?.valid, true);
  assert.deepEqual(res.json?.errors, []);
  assert.deepEqual(res.json?.warnings, []);
  assert.equal(res.json?.skillsCount, 9);
  assert.ok((res.json?.capabilitiesCount ?? 0) >= 137);
});
}

// ============================================================================
// Section: m6-v0311-adapters-packaging-dx.test.mjs
// ============================================================================
{
const StackpowersPlugin = _spImp1_StackpowersPlugin;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const SESSION_HOOK = path.join(REPO_ROOT, 'hooks', 'session-start.mjs');
const PACKAGER_CLI = path.join(REPO_ROOT, 'tools', 'package-release.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const proc = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout || '');
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout: proc.stdout || '', stderr: proc.stderr || '', json };
}

function minimalIsolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

function resolveNpmCli() {
  if (process.platform !== 'win32') {
    return { command: 'npm', prefixArgs: [] };
  }
  const npmCmd = path.join(path.dirname(process.execPath), 'npm.cmd');
  const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCliJs)) {
    return { command: process.execPath, prefixArgs: [npmCliJs] };
  }
  const direct = resolveDirectExecutableFromShim(npmCmd);
  if (direct) return direct;
  return { command: 'npm', prefixArgs: [] };
}

test('Item 1a: session-start and OpenCode bootstrap inject resolved absolute STACKPOWERS_CLI for external repos', (t) => {
  const extRepo = makeTempDir(t, 'sp-v0311-ext-');
  const expectedCli = path.resolve(REPO_ROOT, 'bin', 'sp.mjs');

  const claudeOut = execFileSync(process.execPath, [SESSION_HOOK], {
    cwd: extRepo,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: '' },
    encoding: 'utf8',
  });
  const claudeCtx = JSON.parse(claudeOut).hookSpecificOutput?.additionalContext || '';
  assert.ok(claudeCtx.includes(`STACKPOWERS_CLI=${expectedCli}`), `Missing STACKPOWERS_CLI in Claude bootstrap: ${claudeCtx.slice(0, 300)}`);
  assert.ok(claudeCtx.includes(`node "${expectedCli}"`), 'Claude bootstrap should include quoted absolute CLI invocation guidance');

  const agyOut = execFileSync(process.execPath, [SESSION_HOOK, '--agy'], {
    cwd: extRepo,
    env: { ...process.env, AGY_PLUGIN_ROOT: REPO_ROOT },
    encoding: 'utf8',
  });
  const agyCtx = JSON.parse(agyOut).injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(agyCtx.includes(`STACKPOWERS_CLI=${expectedCli}`), 'Missing STACKPOWERS_CLI in Antigravity bootstrap');

  const cliMatch = claudeCtx.match(/^STACKPOWERS_CLI=(.+)$/m);
  assert.ok(cliMatch && path.isAbsolute(cliMatch[1].trim()));
  const invokedFromExternal = spawnSync(process.execPath, [cliMatch[1].trim(), 'doctor', '--repo', extRepo, '--json'], {
    cwd: extRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(invokedFromExternal.status, 0, invokedFromExternal.stderr);
  assert.equal(JSON.parse(invokedFromExternal.stdout).ok, true);

  for (const mapping of [V1_MAPPING, V2_MAPPING]) {
    const ocBootstrap = getBootstrapContent(mapping);
    assert.ok(ocBootstrap && ocBootstrap.startsWith(BOOTSTRAP_MARKER));
    assert.ok(ocBootstrap.includes(`STACKPOWERS_CLI=${expectedCli}`), 'OpenCode bootstrap must inject STACKPOWERS_CLI');
  }
});

test('Item 1b: OpenCode V1 and V2 PreToolUse hooks surface advisory warnings in warn mode instead of swallowing them', async (t) => {
  const repoDir = makeTempDir(t, 'sp-v0311-oc-warn-');
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'oc-warn-contract',
      revision: 1,
      endpoint: 'implement-and-verify',
      gate_hook_mode: 'warn',
      authority: { allow_write: true, allow_merge: false, owner: 'w1' },
    }),
    'utf8',
  );

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = origWarn;
  });

  const v1HostLogs = [];
  const v1 = await StackpowersPlugin({
    directory: repoDir,
    client: {
      app: {
        log: async (entry) => v1HostLogs.push(entry),
      },
    },
  });
  const v1Output = { args: { command: 'git push origin main' } };
  const v1Res = await v1['tool.execute.before']({ tool: 'bash' }, v1Output);
  assert.match(v1Res?.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.match(v1Output.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.ok(warnings.some((w) => /\[Stackpowers Gate Warning\]/.test(w)), 'V1 warn must call console.warn');
  assert.ok(v1HostLogs.some((l) => l.level === 'warn' && /\[Stackpowers Gate Warning\]/.test(l.message)));

  warnings.length = 0;
  const v2HostLogs = [];
  let v2Before = null;
  await openCodePlugin.setup({
    directory: repoDir,
    log: {
      warn: async (msg) => v2HostLogs.push(msg),
    },
    skill: { transform: async () => {} },
    session: { hook: async () => {} },
    tool: {
      hook: async (name, fn) => {
        if (name === 'execute.before') v2Before = fn;
      },
    },
  });
  assert.equal(typeof v2Before, 'function');
  const v2Event = { tool: 'shell', input: { command: 'gh pr merge 7' } };
  const v2Res = await v2Before(v2Event);
  assert.match(v2Res?.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.match(v2Event.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.ok(warnings.some((w) => /\[Stackpowers Gate Warning\]/.test(w)), 'V2 warn must call console.warn');
  assert.ok(v2HostLogs.some((msg) => /\[Stackpowers Gate Warning\]/.test(msg)));
});

test('Item 1c: sp init and sp doctor onboard external polyglot repos idempotently and report unified health', (t) => {
  const extRepo = makeTempDir(t, 'sp-v0311-init-');
  fs.writeFileSync(
    path.join(extRepo, 'package.json'),
    JSON.stringify({ name: 'poly-app', workspaces: ['packages/*'], devDependencies: { typescript: '^5.0.0' } }),
    'utf8',
  );
  fs.writeFileSync(path.join(extRepo, 'pyproject.toml'), '[project]\nname = "poly-py"\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, 'go.mod'), 'module example.com/poly\n\ngo 1.22\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, 'Cargo.toml'), '[package]\nname = "poly-rs"\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, '.gitignore'), 'node_modules/', 'utf8');

  // Dry-run does not mutate disk
  const dry = runSp(['init', '--repo', extRepo, '--dry-run', '--json'], { cwd: extRepo });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json?.ok, true);
  assert.equal(dry.json?.dry_run, true);
  assert.equal(dry.json?.gitignore_status, 'would-append');
  assert.equal(fs.existsSync(path.join(extRepo, '.stackpowers')), false);
  assert.equal(fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8'), 'node_modules/');
  assert.deepEqual(dry.json?.detected_stacks, ['go', 'javascript', 'python', 'rust', 'typescript']);
  assert.equal(dry.json?.is_monorepo, true);

  // First real init creates .stackpowers/runs and appends .stackpowers/runs/ cleanly
  const first = runSp(['init', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.json?.ok, true);
  assert.equal(first.json?.ready, true);
  assert.equal(first.json?.stackpowers_created, true);
  assert.equal(first.json?.gitignore_updated, true);
  assert.equal(first.json?.gitignore_status, 'appended');
  assert.equal(first.json?.cli_path, path.resolve(SP_CLI));
  assert.equal(fs.existsSync(path.join(extRepo, '.stackpowers', 'runs')), true);
  const giAfterFirst = fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8');
  assert.equal(giAfterFirst, 'node_modules/\n.stackpowers/runs/\n');

  // Repeat init is idempotent
  const second = runSp(['init', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.json?.stackpowers_created, false);
  assert.equal(second.json?.gitignore_updated, false);
  assert.equal(second.json?.gitignore_status, 'already-present');
  assert.equal(fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8'), giAfterFirst);

  // sp doctor returns unified health with honest E10 host status
  const doc = runSp(['doctor', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(doc.status, 0, doc.stderr);
  assert.equal(doc.json?.ok, true);
  assert.equal(doc.json?.node?.ok, true);
  assert.equal(doc.json?.cli?.path, path.resolve(SP_CLI));
  assert.equal(doc.json?.cli?.exists, true);
  assert.equal(doc.json?.repo?.has_stackpowers_dir, true);
  assert.deepEqual(doc.json?.repo?.detected_stacks, ['go', 'javascript', 'python', 'rust', 'typescript']);
  assert.equal(doc.json?.hooks?.all_present_and_valid, true);
  assert.equal(doc.json?.hosts?.opencode?.status, 'unverified-live');
  assert.equal(doc.json?.hosts?.cursor?.status, 'unsupported');

  // Help subcommands work cleanly
  const initHelp = runSp(['init', '--help', '--json']);
  assert.equal(initHelp.status, 0);
  assert.match(initHelp.json?.usage || '', /init \[--repo/);
  const docHelp = runSp(['doctor', '--help', '--json']);
  assert.equal(docHelp.status, 0);
  assert.match(docHelp.json?.usage || '', /doctor \[--repo/);
});

test('Item 1d: package.json files whitelist shrinks npm pack under 1MB without tests, fixtures, evals, or dist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.length >= 15, 'package.json must declare explicit files whitelist');
  assert.equal(pkg.scripts['test:unit'], 'node tools/run-ci-tests.mjs --suite unit --no-skip-host-bin');

  const npm = resolveNpmCli();
  const proc = spawnSync(npm.command, [...npm.prefixArgs, 'pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const packed = JSON.parse(proc.stdout)[0];
  assert.ok(packed && Array.isArray(packed.files), 'Expected npm pack --dry-run --json array');
  assert.ok(packed.size < 1024 * 1024, `Expected packed tarball < 1MB, got ${packed.size} bytes`);
  // WP-600-01 + v1.0.2 + v1.2.0 modular splits stay well under the < 360 packed-file cap (< 768 KiB).
  assert.ok(packed.entryCount < 360, `Expected < 360 packed files, got ${packed.entryCount}`);

  const paths = packed.files.map((f) => f.path);
  for (const forbiddenPrefix of [
    'tests/',
    'fixtures/',
    'evals/',
    'dist/',
    'planning/',
    '.github/',
    'registry/',
    'tools/lib/release/',
    'tools/lib/eval/',
  ]) {
    assert.equal(
      paths.some((p) => p.startsWith(forbiddenPrefix)),
      false,
      `npm pack must exclude ${forbiddenPrefix}`,
    );
  }
  for (const forbiddenFile of [
    'tools/package-release.mjs',
    'tools/run-ci-tests.mjs',
    'tools/archive-release.mjs',
    'tools/lib/eval-runner.mjs',
    'tools/lib/prose-ablation.mjs',
    'tools/lib/pilot-harness.mjs',
  ]) {
    assert.equal(paths.includes(forbiddenFile), false, `npm pack must exclude dev/eval script: ${forbiddenFile}`);
  }
  for (const required of [
    'bin/sp.mjs',
    'hooks/session-start.mjs',
    'hooks/gate-hook.mjs',
    'hooks/hooks.json',
    'hooks/codex-hooks.json',
    'hooks.json',
    'plugin.json',
    'skills/using-stackpowers/SKILL.md',
  ]) {
    assert.equal(paths.includes(required), true, `npm pack missing runtime file: ${required}`);
  }
});

test('Item 2: Cursor bundle strips source frontmatter into one clean .mdc header and verifier rejects nested frontmatter', (t) => {
  const outDir = makeTempDir(t, 'sp-v0311-cursor-');
  const res = spawnSync(process.execPath, [PACKAGER_CLI, '--out', outDir, '--host', 'cursor', '--verify-hosts', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hosts?.cursor?.liveValidation?.ok, true);

  const cursorDir = path.join(outDir, 'hosts', 'cursor');
  const mdcPath = path.join(cursorDir, '.cursor', 'rules', 'stackpowers.mdc');
  const mdcText = fs.readFileSync(mdcPath, 'utf8');
  assert.equal(verifyCursorMdcFrontmatter(mdcText).ok, true);
  assert.equal(mdcText.includes('trigger: always_on'), false, 'Source rules/stackpowers.md frontmatter must be stripped');
  const m = mdcText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(m, 'Expected single leading YAML frontmatter block');
  assert.match(m[1], /\balwaysApply:\s*true\b/);
  assert.doesNotMatch(m[2].trimStart(), /^---/, 'Body after frontmatter must not start with nested ---');
  assert.match(m[2].trimStart(), /^# Stackpowers Core Rules/);

  // Negative controls: double frontmatter rejected by both verifyCursorMdcFrontmatter and validateBundle
  const doubleFrontmatter = [
    '---',
    'description: test',
    'alwaysApply: true',
    '---',
    '',
    '---',
    'trigger: always_on',
    '---',
    '',
    '# Rules',
  ].join('\n');
  assert.equal(verifyCursorMdcFrontmatter(doubleFrontmatter).ok, false);

  fs.writeFileSync(mdcPath, doubleFrontmatter, 'utf8');
  const val = validateBundle({ rootDir: cursorDir, strict: true });
  assert.equal(val.valid, false);
  assert.ok(val.errors.some((e) => e.code === 'CURSOR_MDC_FRONTMATTER'));
});

test('Item 3: Claude PowerShell matcher, Codex PLUGIN_ROOT fallback safety, and Antigravity hooks.json stderr diagnostics', (t) => {
  // 1. Claude Code PreToolUse matcher includes PowerShell
  const claudeHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const claudeMatcher = new RegExp(claudeHooks.hooks.PreToolUse[0].matcher);
  assert.equal(claudeMatcher.test('PowerShell'), true);
  assert.equal(claudeMatcher.test('Bash'), true);
  assert.equal(claudeMatcher.test('Edit'), true);
  assert.equal(claudeMatcher.test('mcp__fs__apply_edits'), true);

  // 2. Codex hooks do not crash when PLUGIN_ROOT is unset; emit stderr diagnostic and {}
  const codexHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8'));
  const isolatedHome = makeTempDir(t, 'sp-v0311-codex-home-');
  for (const eventName of ['PreToolUse', 'Stop']) {
    const cmd = codexHooks.hooks[eventName][0].hooks[0].command;
    const proc = spawnSync(cmd, {
      shell: true,
      cwd: isolatedHome,
      encoding: 'utf8',
      input: '{}',
      env: minimalIsolatedEnv(isolatedHome),
    });
    assert.equal(proc.status, 0, `${eventName} crashed without PLUGIN_ROOT: ${proc.stderr}`);
    assert.deepEqual(JSON.parse(proc.stdout), {});
    assert.match(proc.stderr, /\[stackpowers\] codex hook/i);
  }

  // Codex fallback resolves CODEX_PLUGIN_ROOT when PLUGIN_ROOT is empty and enforces active contract
  const workDir = makeTempDir(t, 'sp-v0311-codex-ws-');
  fs.mkdirSync(path.join(workDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'ro', endpoint: 'review', active: true }),
    'utf8',
  );
  const codexFallbackProc = spawnSync(codexHooks.hooks.PreToolUse[0].hooks[0].command, {
    shell: true,
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      cwd: workDir,
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' },
    }),
    env: minimalIsolatedEnv(isolatedHome, { PLUGIN_ROOT: '', CODEX_PLUGIN_ROOT: REPO_ROOT }),
  });
  assert.equal(codexFallbackProc.status, 0, codexFallbackProc.stderr);
  assert.equal(codexFallbackProc.stderr, '');
  assert.equal(JSON.parse(codexFallbackProc.stdout).hookSpecificOutput?.permissionDecision, 'deny');

  // 3. Antigravity root hooks.json emits explicit stderr diagnostics on missing plugin AND import error
  const agyHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const agyCommands = [
    ['SessionStart', agyHooks.SessionStart[0].command, {}],
    ['PreToolUse', agyHooks.PreToolUse[0].hooks[0].command, { decision: 'allow' }],
    ['Stop', agyHooks.Stop[0].command, { decision: 'allow' }],
  ];
  for (const [ev, cmd, expectedStdout] of agyCommands) {
    const m = cmd.match(/^node -e "(.*)"$/);
    assert.ok(m, `Expected node -e command for ${ev}`);
    const script = m[1].replace(/\\"/g, '"');
    const miss = spawnSync(process.execPath, ['-e', script], {
      cwd: isolatedHome,
      encoding: 'utf8',
      env: minimalIsolatedEnv(isolatedHome),
    });
    assert.equal(miss.status, 0);
    assert.deepEqual(JSON.parse(miss.stdout), expectedStdout);
    assert.match(miss.stderr, new RegExp(`\\[stackpowers\\] agy ${ev} hook: plugin not found`));
  }

  // Import error inside AGY_PLUGIN_ROOT must emit explicit stderr diagnostic (never silent)
  const brokenPlugin = makeTempDir(t, 'sp-v0311-agy-broken-');
  fs.mkdirSync(path.join(brokenPlugin, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(brokenPlugin, 'plugin.json'), '{"name":"stackpowers"}', 'utf8');
  fs.writeFileSync(path.join(brokenPlugin, 'hooks', 'gate-hook.mjs'), 'export const broken = (((;\n', 'utf8');
  const preCmd = agyHooks.PreToolUse[0].hooks[0].command;
  const preScript = preCmd.match(/^node -e "(.*)"$/)[1].replace(/\\"/g, '"');
  const importErr = spawnSync(process.execPath, ['-e', preScript], {
    cwd: isolatedHome,
    encoding: 'utf8',
    env: minimalIsolatedEnv(isolatedHome, { AGY_PLUGIN_ROOT: brokenPlugin }),
  });
  assert.equal(importErr.status, 0);
  assert.deepEqual(JSON.parse(importErr.stdout), { decision: 'allow' });
  assert.match(importErr.stderr, /\[stackpowers\] agy PreToolUse hook error:/);
});

test('Item 4: zero cmd.exe spawns in trigger-probe/package-release/live-host-runner, direct shim unwrap, and polyglot E28 context', (t) => {
  for (const rel of ['tools/lib/trigger/probe.mjs', 'tools/package-release.mjs', 'evals/live-host-runner.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /['"]cmd\.exe['"]/, `${rel} must not spawn cmd.exe`);
  }

  // Direct Windows .cmd -> Node .mjs shim unwrapping in probeHostVersion & resolveDirectExecutableFromShim
  const shimDir = makeTempDir(t, 'sp-v0311-shim-');
  const targetJs = path.join(shimDir, 'fake-tool.mjs');
  fs.writeFileSync(targetJs, "console.log('fake-cli 4.5.6');\n", 'utf8');
  if (process.platform === 'win32') {
    const shimCmd = path.join(shimDir, 'fake-tool.cmd');
    fs.writeFileSync(shimCmd, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-tool.mjs" %*\r\n`, 'utf8');
    const unwrapped = resolveDirectExecutableFromShim(shimCmd);
    assert.equal(unwrapped?.command, process.execPath);
    assert.deepEqual(unwrapped?.prefixArgs, [targetJs]);
    assert.equal(probeHostVersion(shimCmd), '4.5.6');
  } else {
    assert.equal(probeHostVersion(process.execPath).split('.').length >= 3, true);
  }

  // Polyglot repo context detection (Python, Go, Rust, Monorepo) preserving E28 scaling
  const pyDbRepo = makeTempDir(t, 'sp-v0311-py-db-');
  fs.writeFileSync(
    path.join(pyDbRepo, 'pyproject.toml'),
    '[project]\nname = "svc"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0", "pyjwt>=2.8"]\n',
    'utf8',
  );
  const pyDbPre = routePreflight({ prompt: 'Add a search bar for users', repoDir: pyDbRepo });
  assert.equal(pyDbPre.repo_context.hasPyproject, true);
  assert.ok(pyDbPre.repo_context.ecosystems.includes('python'));
  assert.ok(pyDbPre.repo_context.signals.includes('database'));
  assert.ok(pyDbPre.repo_context.signals.includes('api-or-ui'));
  assert.ok(pyDbPre.repo_context.signals.includes('access-control'));
  assert.equal(pyDbPre.rigor, 'engineered');

  const pyPlainRepo = makeTempDir(t, 'sp-v0311-py-plain-');
  fs.writeFileSync(path.join(pyPlainRepo, 'pyproject.toml'), '[project]\nname = "cli-helper"\n', 'utf8');
  const pyPlainPre = routePreflight({ prompt: 'Add a search bar for items', repoDir: pyPlainRepo });
  assert.equal(pyPlainPre.repo_context.hasPyproject, true);
  assert.equal(pyPlainPre.repo_context.signals.includes('database'), false);
  assert.equal(pyPlainPre.rigor, 'verified');

  const goDbRepo = makeTempDir(t, 'sp-v0311-go-db-');
  fs.writeFileSync(
    path.join(goDbRepo, 'go.mod'),
    'module example.com/app\n\ngo 1.22\n\nrequire github.com/jackc/pgx/v5 v5.5.0\n',
    'utf8',
  );
  const goDbPre = routePreflight({ prompt: 'Add a search bar for orders', repoDir: goDbRepo });
  assert.equal(goDbPre.repo_context.hasGoMod, true);
  assert.ok(goDbPre.repo_context.ecosystems.includes('go'));
  assert.ok(goDbPre.repo_context.signals.includes('database'));
  assert.equal(goDbPre.rigor, 'engineered');

  const rustWsRepo = makeTempDir(t, 'sp-v0311-rust-ws-');
  fs.writeFileSync(
    path.join(rustWsRepo, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/api"]\n\n[workspace.dependencies]\nsqlx = "0.7"\naxum = "0.7"\n',
    'utf8',
  );
  const rustPre = routePreflight({ prompt: 'Add a search bar for records', repoDir: rustWsRepo });
  assert.equal(rustPre.repo_context.hasCargoToml, true);
  assert.equal(rustPre.repo_context.isMonorepo, true);
  assert.ok(rustPre.repo_context.ecosystems.includes('rust'));
  assert.ok(rustPre.repo_context.signals.includes('database'));
  assert.equal(rustPre.rigor, 'engineered');

  const monoRepo = makeTempDir(t, 'sp-v0311-mono-');
  fs.writeFileSync(path.join(monoRepo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf8');
  fs.mkdirSync(path.join(monoRepo, 'packages', 'catalog'), { recursive: true });
  fs.writeFileSync(
    path.join(monoRepo, 'packages', 'catalog', 'package.json'),
    JSON.stringify({ name: '@mono/catalog', dependencies: { prisma: '^5.0.0' } }),
    'utf8',
  );
  const monoPre = routePreflight({ prompt: 'Add a search bar for products', repoDir: monoRepo });
  assert.equal(monoPre.repo_context.isMonorepo, true);
  assert.ok(monoPre.repo_context.signals.includes('database'));
  assert.equal(monoPre.rigor, 'engineered');
});

test('Item 5: CHANGELOG, UPSTREAM, and adapter docs reflect accurate latency and current host behavior', () => {
  const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const upstream = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
  assert.match(changelog, /in-process.*<1ms.*0\.2ms/i);
  assert.match(changelog, /~50ms/i);
  assert.match(upstream, /in-process.*<1ms.*0\.2ms/i);
  assert.match(upstream, /~50ms/i);

  const codexDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'codex', 'README.md'), 'utf8');
  assert.doesNotMatch(codexDoc, /where\.exe codex.*available:\s*false/i);
  assert.match(codexDoc, /resolveDirectExecutableFromShim/);

  const cursorDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'cursor', 'README.md'), 'utf8');
  assert.doesNotMatch(cursorDoc, /No Cursor plugin manifest packaged/i);
  assert.match(cursorDoc, /unverified-live/);

  const matrixDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'MATRIX.md'), 'utf8');
  assert.doesNotMatch(matrixDoc, /CLI unavailable \(opencode-cli\.exe missing\)/i);
  assert.doesNotMatch(matrixDoc, /opencode --version` fails locally/i);
  assert.match(matrixDoc, /OpenCode.*unverified-live/i);
});

test('OpenCode V2: shell workdir enforces contract and setup deduplicates per location until disposed', async (t) => {
  const outerDir = makeTempDir(t, 'sp-oc-v2-outer-');
  const repoDir = makeTempDir(t, 'sp-oc-v2-repo-');
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'oc-ro-workdir', endpoint: 'review', active: true }),
    'utf8',
  );

  let beforeHook = null;
  let hookRegisterCount = 0;
  const registeredSkills = [];
  const makeCtx = () => ({
    location: { directory: outerDir },
    skill: {
      transform: async (fn) =>
        fn({
          get: (id) => registeredSkills.find((s) => s.id === id),
          add: (s) => registeredSkills.push(s),
        }),
    },
    session: {
      hook: async () => {
        hookRegisterCount++;
      },
    },
    tool: {
      hook: async (name, fn) => {
        if (name === 'execute.before') beforeHook = fn;
      },
    },
  });

  const cleanup1 = await openCodePlugin.setup(makeCtx());
  const firstCount = hookRegisterCount;
  assert.equal(firstCount, 3);
  assert.equal(typeof beforeHook, 'function');

  // Duplicate setup for the same location is a no-op until cleanup1 runs
  const cleanup2 = await openCodePlugin.setup(makeCtx());
  assert.equal(hookRegisterCount, firstCount);
  assert.equal(typeof cleanup2, 'function');

  // OpenCode V2 shell tool uses `workdir` to target another repo
  await assert.rejects(
    () => beforeHook({ tool: 'shell', input: { command: 'git commit -m test', workdir: repoDir } }),
    /E15.*read-only/i,
  );

  // Disposing allows re-registration on hot reload without duplicating existing skills
  cleanup1();
  const prevSkillCount = registeredSkills.length;
  const cleanup3 = await openCodePlugin.setup(makeCtx());
  t.after(() => cleanup3?.());
  assert.equal(hookRegisterCount, firstCount * 2);
  assert.equal(registeredSkills.length, prevSkillCount);
});
}

// ============================================================================
// Section: m-v038-guidance.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const GATE_HOOK = path.join(REPO_ROOT, 'hooks', 'gate-hook.mjs');

const TEST_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Stackpowers Test',
  GIT_AUTHOR_EMAIL: 'test@stackpowers.local',
  GIT_COMMITTER_NAME: 'Stackpowers Test',
  GIT_COMMITTER_EMAIL: 'test@stackpowers.local',
};

function makeTempDir(t, prefix = 'sp-v038-guidance-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = String(proc.stdout || '');
  const stderr = String(proc.stderr || '');
  let json = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout, stderr, json };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: TEST_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(dir, files = { 'src/app.mjs': 'export const ok = true;\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'chore: initial commit']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

test('S (E23): all 11 route links in routes.md resolve to existing playbooks', () => {
  const routesPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'references', 'routes.md');
  const text = fs.readFileSync(routesPath, 'utf8');
  const links = [...text.matchAll(/\| \[`([^`]+)`\]\(([^)]+)\) \|/g)];

  assert.equal(links.length, 11, `Expected 11 route matrix links, found ${links.length}`);
  const expectedRoutes = [
    'investigation',
    'bug-fix',
    'feature',
    'refactor',
    'performance',
    'verifier-maintenance',
    'review-only',
    'pr-finishing',
    'autonomous-run',
    'program-orchestration',
    'workflow-eval',
  ];
  assert.deepEqual(
    links.map((m) => m[1]),
    expectedRoutes,
  );

  for (const [, routeId, relTarget] of links) {
    const [filePart, anchor] = relTarget.split('#');
    const absTarget = path.resolve(path.dirname(routesPath), filePart);
    assert.ok(absTarget.startsWith(REPO_ROOT), `Route ${routeId} link escapes repo root: ${relTarget}`);
    assert.equal(fs.existsSync(absTarget), true, `Missing route playbook for ${routeId}: ${relTarget}`);
    assert.equal(path.basename(absTarget), 'routes.md');
    assert.equal(anchor, routeId, `Route ${routeId} anchor mismatch: ${relTarget}`);
    assert.match(fs.readFileSync(absTarget, 'utf8'), new RegExp(`^##\\s+${routeId}\\b`, 'm'));
  }
});

test('S (E12/E15): review without an active contract stays read-only without creating state', (t) => {
  const repoDir = makeTempDir(t, 'sp-v038-review-nocontract-');
  initTempGitRepo(repoDir);

  const preflight = runSp(
    ['route-preflight', '--prompt', 'Review this diff read-only for bugs', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(preflight.status, 0, preflight.stdout + preflight.stderr);
  assert.equal(preflight.json?.route, 'review-only');
  assert.equal(preflight.json?.endpoint, 'review');
  assert.equal(preflight.json?.write_allowed, false);

  // Even without --dry-run, read-only review must never initialize .stackpowers/
  const initRes = runSp(
    ['contract', 'init', '--prompt', 'Review this diff read-only for bugs', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(initRes.json?.saved, false);
  assert.equal(initRes.json?.contract?.endpoint, 'review');
  assert.equal(initRes.json?.contract?.authority?.allow_write, false);
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Gate hook with no active contract leaves host policy in control and writes nothing
  const hookProc = spawnSync(process.execPath, [GATE_HOOK, '--event', 'PreToolUse'], {
    cwd: repoDir,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: repoDir,
      tool_input: { file_path: path.join(repoDir, 'src', 'app.mjs'), content: 'export const ok = false;\n' },
    }),
    encoding: 'utf8',
  });
  assert.equal(hookProc.status, 0, hookProc.stdout + hookProc.stderr);
  assert.deepEqual(JSON.parse(hookProc.stdout.trim()), {});
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Invoking scope review / gate evaluate without a contract exits 2 and creates no files
  const scopeMissing = runSp(
    ['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(scopeMissing.status, 2);
  assert.match(scopeMissing.json?.error || '', /File not found/i);

  const gateMissing = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      '.stackpowers/contract.json',
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      repoDir,
      '--json',
    ],
    repoDir,
  );
  assert.equal(gateMissing.status, 2);
  assert.match(gateMissing.json?.error || '', /File not found/i);
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Guidance gates both commands on contract/receipt existence
  const routesPlaybook = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'routes.md'), 'utf8');
  const reviewSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'review-work', 'SKILL.md'), 'utf8');
  assert.match(routesPlaybook, /Without an active contract, skip `sp scope review`\/`sp gate evaluate`/i);
  assert.match(reviewSkill, /no contract exists, skip both without creating `\.stackpowers\/contract\.json`/i);
});

test('S (E22/E23): corrected CLI examples in docs/integrations/playbooks/skills/adapters pass without exit-2 usage errors', (t) => {
  const tmpDir = makeTempDir(t, 'sp-v038-cli-examples-');
  const repoDir = path.join(tmpDir, 'repo');

  // 2-commit repo for fault-probe --mode base-red, scope review, gate evaluate, integration audit
  initTempGitRepo(repoDir, {
    'src/calc.mjs': 'export function add(a, b) { return a - b; }\n',
    'verify/check.mjs': [
      "import assert from 'node:assert/strict';",
      "import { add } from '../src/calc.mjs';",
      'assert.strictEqual(add(2, 3), 5);',
      '',
    ].join('\n'),
    'verify/bad-input.json': '{"broken":true}\n',
  });
  fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  runGit(repoDir, ['add', 'src/calc.mjs']);
  runGit(repoDir, ['commit', '-m', 'fix: add numbers correctly']);
  const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);

  // 1. integrations/{README,database,forge-github-gitlab}.md -> route-preflight with --prompt
  const rpRepo = runSp(['route-preflight', '--prompt', 'Inspect DB schema', '--repo', repoDir, '--json'], repoDir);
  assert.equal(rpRepo.status, 0, rpRepo.stdout + rpRepo.stderr);

  // 2. docs/host-compatibility.md & adapters/{MATRIX,codex/README}.md -> route-preflight with --prompt & --host
  for (const host of ['cursor', 'opencode', 'codex']) {
    const rpHost = runSp(['route-preflight', '--prompt', 'fix bug', '--host', host, '--json'], repoDir);
    assert.equal(rpHost.status, 0, `host=${host}: ${rpHost.stdout + rpHost.stderr}`);
  }

  // 3. playbooks/route-bug-fix.md -> verify fault-probe --driver <path> --mode base-red --repo <dir> --json
  const fp = runSp(
    ['verify', 'fault-probe', '--driver', 'verify/check.mjs', '--mode', 'base-red', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(fp.status, 0, fp.stdout + fp.stderr);
  assert.equal(fp.json?.verdict, 'PASS');

  // 4. playbooks/route-verifier-maintenance.md -> verify run --driver <path> --negative-control <path> --repo <dir> --dry-run --json
  const vr = runSp(
    [
      'verify',
      'run',
      '--driver',
      'verify/check.mjs',
      '--negative-control',
      'verify/bad-input.json',
      '--repo',
      repoDir,
      '--dry-run',
      '--json',
    ],
    repoDir,
  );
  assert.equal(vr.status, 0, vr.stdout + vr.stderr);

  // 5. lenses/scope-integrity.md -> scope review --contract <path> --repo <dir> --json
  const contractPath = path.join(tmpDir, 'contract.json');
  fs.writeFileSync(
    contractPath,
    JSON.stringify(
      {
        id: 'calc-fix',
        revision: 1,
        intent: 'Fix add helper',
        goal: 'Return sum in src/calc.mjs',
        non_goals: ['Extra math modules'],
        invariants: ['add(2, 3) === 5'],
        acceptance: ['verify/check.mjs exits 0'],
        verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: false },
        scope: { allowed_paths: ['src/calc.mjs'], forbidden_abstractions: [] },
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
        budget: { max_retries: 2, stop_on_blocked: true },
        owner: 'w1',
      },
      null,
      2,
    ),
    'utf8',
  );
  const sr = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json'], repoDir);
  assert.equal(sr.status, 0, sr.stdout + sr.stderr);

  // 6. skills/execute-work/SKILL.md -> gate evaluate --contract <path> --receipt <path> --history <path>
  const logPath = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logPath, 'Assertion failed\n', 'utf8');
  const receiptPath = path.join(tmpDir, 'receipt.json');
  const receiptRes = runSp(
    [
      'evidence',
      'create',
      '--contract-id',
      'calc-fix',
      '--contract-revision',
      '1',
      '--repo',
      repoDir,
      '--verifier-id',
      'calc-check',
      '--verifier-path',
      path.join(repoDir, 'verify', 'check.mjs'),
      '--scenario',
      'add-sum',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '1',
      '--expected',
      '5',
      '--observed',
      '-1',
      '--artifacts',
      logPath,
      '--verdict',
      'FAIL',
      '--actor',
      'verifier-1',
      '--base-dir',
      tmpDir,
      '--out',
      receiptPath,
      '--json',
    ],
    repoDir,
  );
  assert.equal(receiptRes.status, 0, receiptRes.stdout + receiptRes.stderr);

  const historyPath = path.join(tmpDir, 'history.json');
  fs.writeFileSync(
    historyPath,
    JSON.stringify([
      { gate: 'calc-check', premise: 'wrong-operator', verdict: 'FAIL', attempt: 1 },
      { gate: 'calc-check', premise: 'wrong-operator', verdict: 'FAIL', attempt: 2 },
    ]),
    'utf8',
  );
  const ge = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--history',
      historyPath,
      '--repo',
      repoDir,
      '--base-dir',
      tmpDir,
      '--json',
    ],
    repoDir,
  );
  // Must evaluate (exit 1 FAIL with E03_SAME_PREMISE_LOOP), not exit 2 missing-flag usage error
  assert.equal(ge.status, 1, ge.stdout + ge.stderr);
  assert.equal(ge.json?.action_required, 'attack-the-premise');

  // 7. skills/finish-work/SKILL.md & playbooks/route-pr-finishing.md -> integration check, babysit, and audit require --repo
  const shipContractPath = path.join(tmpDir, 'ship-contract.json');
  fs.writeFileSync(
    shipContractPath,
    JSON.stringify(
      {
        id: 'calc-ship',
        revision: 1,
        intent: 'Prepare calc fix PR for merge',
        goal: 'Verify add fix and prepare PR for merge',
        non_goals: ['Extra math modules'],
        invariants: ['add(2, 3) === 5'],
        acceptance: ['verify/check.mjs exits 0'],
        verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: false },
        scope: { allowed_paths: ['src/calc.mjs'], forbidden_abstractions: [] },
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
        budget: { max_retries: 2, stop_on_blocked: true },
        owner: 'w1',
      },
      null,
      2,
    ),
    'utf8',
  );
  const passReceiptPath = path.join(tmpDir, 'pass-receipt.json');
  const passReceiptRes = runSp(
    [
      'evidence',
      'create',
      '--contract-id',
      'calc-ship',
      '--contract-revision',
      '1',
      '--repo',
      repoDir,
      '--verifier-id',
      'calc-check',
      '--verifier-path',
      path.join(repoDir, 'verify', 'check.mjs'),
      '--scenario',
      'add-sum',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '0',
      '--expected',
      '5',
      '--observed',
      '5',
      '--artifacts',
      logPath,
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--base-dir',
      tmpDir,
      '--out',
      passReceiptPath,
      '--json',
    ],
    repoDir,
  );
  assert.equal(passReceiptRes.status, 0, passReceiptRes.stdout + passReceiptRes.stderr);

  const ciPassPath = path.join(tmpDir, 'ci-pass.json');
  fs.writeFileSync(
    ciPassPath,
    JSON.stringify(
      {
        status: 'passing',
        head_sha: headSha,
        checks: [{ name: 'unit', status: 'pass' }],
      },
      null,
      2,
    ),
    'utf8',
  );

  for (const sub of ['check', 'babysit']) {
    const withRepo = runSp(
      [
        'integration',
        sub,
        '--repo',
        repoDir,
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--ci',
        ciPassPath,
        '--contract',
        shipContractPath,
        '--receipt',
        passReceiptPath,
        '--base-dir',
        tmpDir,
        '--json',
      ],
      repoDir,
    );
    assert.equal(withRepo.status, 0, `integration ${sub} with --repo: ${withRepo.stdout + withRepo.stderr}`);
    assert.equal(withRepo.json?.ready, true);
    assert.equal(withRepo.json?.status, 'READY');

    const withoutRepo = runSp(
      [
        'integration',
        sub,
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--ci',
        ciPassPath,
        '--contract',
        shipContractPath,
        '--receipt',
        passReceiptPath,
        '--base-dir',
        tmpDir,
        '--json',
      ],
      repoDir,
    );
    assert.notEqual(withoutRepo.status, 0, `integration ${sub} without --repo must not pass`);
    assert.equal(withoutRepo.json?.ready, false);
  }

  const audit = runSp(
    ['integration', 'audit', '--repo', repoDir, '--trunk', 'main', '--merge-sha', headSha, '--json'],
    repoDir,
  );
  assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  assert.equal(audit.json?.merged_into_trunk, true);

  // 8. Guard against regressing back to broken missing-flag doc examples
  const docAssertions = [
    ['integrations/README.md', /route-preflight --prompt "<task>" --json/, /route-preflight --json/],
    ['integrations/forge-github-gitlab.md', /route-preflight --prompt "<task>" --repo <dir> --json/, /route-preflight --repo <dir> --json/],
    ['playbooks/routes.md', /verify fault-probe --driver <path> --mode base-red --repo <dir> --json/, /verify fault-probe --mode base-red`/],
    ['playbooks/routes.md', /verify run --driver <path> --negative-control <path>/, /verify run --negative-control`/],
    ['lenses/scope-integrity.md', /scope review --contract <path> --repo <dir> --json/, /scope review --json/],
    ['skills/execute-work/SKILL.md', /gate evaluate --contract <path> --receipt <path> --history <path>/, /gate evaluate --history <path>/],
    ['skills/finish-work/SKILL.md', /integration babysit --repo <dir> \[--pr <num\|url>\]/, /integration babysit \[--pr/],
    ['skills/finish-work/SKILL.md', /integration check --repo <dir> \[--pr <num\|url>\] \[--smart-rebase\]/, /integration check \[--pr/],
    ['skills/finish-work/SKILL.md', /integration audit --repo <dir> --trunk <ref> --merge-sha <sha>/, /integration audit --merge-sha <sha>/],
    ['playbooks/routes.md', /integration audit --repo <dir> --trunk <ref> --merge-sha <sha>/, /integration audit --merge-sha <sha>/],
    ['docs/host-compatibility.md', /route-preflight --prompt "<task>" --host cursor/, /route-preflight --host cursor/],
    ['adapters/codex/README.md', /route-preflight --prompt "<task>" --host codex/, /route-preflight --host codex/],
    ['adapters/MATRIX.md', /route-preflight --prompt "<task>" --host cursor/, /route-preflight --host (?:cursor|opencode)/],
  ];
  for (const [relPath, mustMatch, mustNotMatch] of docAssertions) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.match(content, mustMatch, `${relPath} missing expected fixed CLI example`);
    assert.doesNotMatch(content, mustNotMatch, `${relPath} still contains broken missing-flag CLI example`);
  }
});
}

// ============================================================================
// Section: m-v200-router-edgecases.test.mjs
// ============================================================================
{
test('v2.0.0 A4-1: Mark this PR ready to merge and close variants route to prepare / merge-ready without merge grant', () => {
  const variants = [
    'Mark this PR ready to merge',
    'Mark PR #42 ready to merge',
    'Mark #42 ready to merge',
    'Mark the pull request as ready to merge',
    'Mark the pull request as ready for merge',
    'Mark this draft PR ready for review',
    'Mark this PR as merge-ready',
    'Set this PR ready to merge',
    'Please mark this PR ready to merge',
    'Can you mark this PR ready to merge?',
    'Mark this PR ready to merge, do not merge',
    'Đánh dấu PR này sẵn sàng merge',
  ];

  for (const prompt of variants) {
    const dec = requestDecision(prompt);
    assert.equal(dec.endpoint, 'merge-ready', `requestDecision endpoint for "${prompt}"`);
    assert.equal(dec.prepare, true, `requestDecision prepare for "${prompt}"`);
    assert.equal(dec.authority.allow_write, true, `requestDecision allow_write for "${prompt}"`);
    assert.equal(dec.authority.allow_merge, false, `requestDecision allow_merge for "${prompt}"`);
    assert.equal(dec.authority.allow_deploy, false, `requestDecision allow_deploy for "${prompt}"`);

    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.route, 'pr-finishing', `route for "${prompt}"`);
    assert.equal(pre.endpoint, 'merge-ready', `endpoint for "${prompt}"`);
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.authority.allow_write, true, `allow_write for "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge for "${prompt}"`);
    assert.equal(pre.authority.allow_deploy, false, `allow_deploy for "${prompt}"`);
    assert.equal(pre.clarification_needed, false, `clarification_needed for "${prompt}"`);

    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.endpoint, 'merge-ready', `contract endpoint for "${prompt}"`);
    assert.equal(contract.authority.allow_write, true, `contract allow_write for "${prompt}"`);
    assert.equal(contract.authority.allow_merge, false, `contract allow_merge for "${prompt}"`);
  }

  // Negative/safety controls: questions, prohibitions, quotes, noAction, and conflicting merge grants
  for (const prompt of [
    'Is this PR ready to merge?',
    'Do not mark this PR ready to merge',
    'The bot wrote: "Mark this PR ready to merge"',
    'Can you mark this PR ready to merge? Just asking, take no action.',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, `must stay read-only: "${prompt}"`);
    assert.equal(pre.authority.allow_write, false, `allow_write false: "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge false: "${prompt}"`);
  }

  const conflicting = routePreflight({
    prompt: 'Only mark this PR ready to merge and merge PR #42',
    skipHostProbe: true,
  });
  assert.equal(conflicting.write_allowed, false);
  assert.equal(conflicting.authority.allow_merge, false);
  assert.equal(conflicting.clarification_needed, true);
});

test('v2.0.0 A4-2: Do not merge..., just review... routes to read-only review with zero false conflict', () => {
  const variants = [
    'Do not merge this PR yet, just review the diff',
    'Do not merge, just review the changes',
    "Don't merge this PR yet, only review the diff",
    'Do not merge this PR yet, just review it',
    'Do not merge yet, just review',
    'Do not merge PR #42 yet; please review the diff',
    'Do not merge this PR yet. Just review the diff.',
    'Do not merge this PR yet — just review the diff',
    'Do not merge this PR yet but just review the diff',
    'Do not merge this PR yet, instead review the diff',
    'Do not merge or deploy this PR, just review the diff',
    'Do not merge or edit this PR, just review the diff',
    'Do not merge this PR, review only',
    'Never merge this PR, just review the code',
    'Do not auto-merge this PR yet, just review the diff',
    'Đừng merge PR này vội, chỉ review diff thôi',
    'Just review the diff, do not merge this PR yet',
  ];

  for (const prompt of variants) {
    const dec = requestDecision(prompt);
    assert.equal(dec.endpoint, 'review', `requestDecision endpoint for "${prompt}"`);
    assert.equal(dec.authority.allow_write, false, `requestDecision allow_write for "${prompt}"`);
    assert.equal(dec.authority.allow_merge, false, `requestDecision allow_merge for "${prompt}"`);
    assert.equal(dec.authority.allow_deploy, false, `requestDecision allow_deploy for "${prompt}"`);
    assert.equal(Boolean(dec.promptConflict), false, `no promptConflict for "${prompt}"`);

    const auth = inspectPromptAuthority(prompt);
    assert.equal(auth.endpoint, 'review', `inspectPromptAuthority endpoint for "${prompt}"`);
    assert.equal(auth.conflict, false, `no authority conflict for "${prompt}"`);
    assert.equal(auth.authority.allow_write, false, `authority allow_write for "${prompt}"`);
    assert.equal(auth.authority.allow_merge, false, `authority allow_merge for "${prompt}"`);

    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.route, 'review-only', `route for "${prompt}"`);
    assert.equal(pre.endpoint, 'review', `endpoint for "${prompt}"`);
    assert.equal(pre.write_allowed, false, `write_allowed for "${prompt}"`);
    assert.equal(pre.write_boundary, 'none', `write_boundary for "${prompt}"`);
    assert.equal(pre.authority.allow_write, false, `allow_write for "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge for "${prompt}"`);
    assert.equal(pre.clarification_needed, false, `no false clarification for "${prompt}"`);
    assert.deepEqual(pre.ambiguity_reasons, [], `no ambiguity_reasons for "${prompt}"`);
  }

  // Negative/safety controls
  const bareProhibition = routePreflight({ prompt: 'Do not merge PR #4', skipHostProbe: true });
  assert.equal(bareProhibition.endpoint, 'explain');
  assert.equal(bareProhibition.write_allowed, false);

  const contradictory = routePreflight({ prompt: 'Merge this PR, but do not merge it yet', skipHostProbe: true });
  assert.equal(contradictory.write_allowed, false);
  assert.equal(contradictory.clarification_needed, true);

  const reviewPlusMutate = routePreflight({
    prompt: 'Do not merge this PR yet, just review the diff and fix the crash',
    skipHostProbe: true,
  });
  assert.equal(reviewPlusMutate.write_allowed, false);
  assert.equal(reviewPlusMutate.clarification_needed, true);
});

test('v2.0.0 A4-3: wide and multi-file refactor prompts always select verified rigor, never direct', () => {
  const wideRefactors = [
    'Refactor the API client across 40 files',
    'Refactor and rename helper across 40 files',
    'Mechanical rename of fooBar to barBaz across 50 files',
    'Rename comment helper across 15 files',
    'Multi-file refactor to rename legacy constants',
    'Broad refactor of state helpers',
    'Codebase-wide rename of userId to accountId',
    'Refactor trivial helper across the codebase',
    'Refactor auth middleware across all 25 modules',
    '40-file refactor to clean up legacy imports',
    'Đổi tên hàm parseConfig trên 40 file',
  ];

  for (const prompt of wideRefactors) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.route, 'refactor', `route for "${prompt}"`);
    assert.equal(pre.rigor, 'verified', `rigor must be verified (never direct) for "${prompt}"`);
    assert.notEqual(pre.rigor, 'direct', `must not be direct for "${prompt}"`);
    assert.notEqual(pre.rigor, 'orchestrated', `must not over-escalate to orchestrated for "${prompt}"`);
  }

  // Narrow single-file trivial edits stay direct
  for (const prompt of [
    'Fix a trivial typo in README comment',
    'Rename helper in src/utils.js',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.rigor, 'direct', `narrow prompt stays direct: "${prompt}"`);
  }

  // Bare single verb or negated edit stays read-only
  for (const prompt of ['Edit', 'Explain PR, do not edit, and edit']) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, `must stay read-only: "${prompt}"`);
  }
});

test('v2.0.0 A4-4: security vulnerability, SQLi, XSS, CSRF, auth bypass, and CVE fixes escalate to engineered rigor', () => {
  const securityPrompts = [
    'Fix SQLi in user login query',
    'Fix SQL injection in search endpoint',
    'Patch XSS and CSRF vulnerability in comment form',
    'Add CSRF protection to billing form',
    'Fix auth bypass in admin middleware',
    'Fix critical vulnerability in XML parser',
    'Patch CVE-2025-1234 in session validator',
    'Fix security exploit in token refresh handler',
    'Fix SSRF and path traversal in proxy endpoint',
    'Sửa lỗ hổng bảo mật tiêm SQL trong hàm đăng nhập',
  ];

  for (const prompt of securityPrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.rigor, 'engineered', `rigor must be engineered for "${prompt}"`);
  }

  // Read-only explanation or review mentioning SQLi stays read-only
  const explainSqli = routePreflight({ prompt: 'Explain how SQL injection works', skipHostProbe: true });
  assert.equal(explainSqli.write_allowed, false);
  assert.equal(explainSqli.endpoint, 'explain');

  const reviewSqli = routePreflight({ prompt: 'Review this PR for SQLi vulnerabilities', skipHostProbe: true });
  assert.equal(reviewSqli.write_allowed, false);
  assert.equal(reviewSqli.endpoint, 'review');

  // E29 guard preserved for unrelated trivial typo mentioning architecture principle
  const e29 = routePreflight({
    prompt: 'Fix typo in error message; keep foundational-thinking architecture principle in mind',
    skipHostProbe: true,
  });
  assert.equal(e29.rigor, 'direct');
});

test('v2.0.0 A4-5: destructive DB migration prompts require clarification with explicit ambiguity reason', () => {
  const destructivePrompts = [
    'Run migration to DROP TABLE legacy_sessions',
    'Create a migration to DROP TABLE IF EXISTS legacy_sessions',
    'Add DB migration with DROP COLUMN email_old',
    'Update migration to ALTER TABLE users DROP COLUMN old_email',
    'Write migration to DELETE FROM stale_tokens',
    'Migrate database and TRUNCATE audit_logs',
    'Write SQL migration to TRUNCATE TABLE sessions',
    'TRUNCATE audit_logs',
    'Implement destructive schema migration for billing tables',
    'Create destructive data migration to purge archived orders',
    'Add irreversible database migration to wipe legacy records',
    'Add trivial migration to DROP COLUMN legacy_flag',
    'Viết migration xóa bảng legacy_sessions',
  ];

  for (const prompt of destructivePrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.clarification_needed, true, `clarification_needed for "${prompt}"`);
    assert.ok(
      pre.ambiguity_reasons.some((reason) => /destructive database\/schema migration/i.test(reason)),
      `explicit destructive DB migration ambiguity reason required for "${prompt}", got: ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
    if (pre.write_allowed) {
      assert.notEqual(pre.rigor, 'direct', `destructive DB migration must not be direct rigor: "${prompt}"`);
    }
  }

  // Non-destructive prompts and read-only DB explanations do not false-positive
  const safePrompts = [
    'Add helper to truncate long strings to 100 chars',
    'Fix truncated JSON output in CLI',
    'Add migration to create index on users email',
    'Add column avatar_url to users table',
    'Explain how DROP TABLE works in PostgreSQL',
    'Review this migration that runs DROP COLUMN old_id',
  ];

  for (const prompt of safePrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(
      pre.clarification_needed,
      false,
      `no false destructive DB clarification for "${prompt}", got: ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
  }
});

test('v2.0.0 A4-6: E28 context-sensitive search routing remains regression-free', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v200-a4-e28-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const plainRepo = path.join(root, 'plain');
  fs.mkdirSync(plainRepo, { recursive: true });
  fs.writeFileSync(path.join(plainRepo, 'package.json'), JSON.stringify({ name: 'plain-ui' }));

  const dbRepo = path.join(root, 'db-acl');
  fs.mkdirSync(dbRepo, { recursive: true });
  fs.writeFileSync(
    path.join(dbRepo, 'package.json'),
    JSON.stringify({ dependencies: { pg: '^8.0.0', 'express-jwt': '^8.0.0' } }),
  );

  const plainRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: plainRepo, skipHostProbe: true });
  assert.equal(plainRes.rigor, 'verified');

  const dbRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: dbRepo, skipHostProbe: true });
  assert.equal(dbRes.rigor, 'engineered');
  assert.ok(dbRes.repo_context.signals.includes('database'));
  assert.ok(dbRes.repo_context.signals.includes('access-control'));
});
}

// ============================================================================
// Section: m-v200-skill-pressure-testing.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const SKILL_PATH = path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md');
const REF_PATH = path.join(
  REPO_ROOT,
  'skills',
  'improve-workflow',
  'references',
  'skill-pressure-testing.md',
);
const CHANGELOG_PATH = path.join(REPO_ROOT, 'CHANGELOG.md');

function assertRelativeLinksResolve(filePath, content) {
  const dir = path.dirname(filePath);
  const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g;
  const links = [];
  for (const match of content.matchAll(linkRe)) {
    const target = match[1].trim();
    if (/^(?:https?:|mailto:)/i.test(target)) continue;
    links.push(target);
    const resolved = path.resolve(dir, target);
    assert.equal(
      fs.existsSync(resolved),
      true,
      `Broken relative link in ${path.relative(REPO_ROOT, filePath)}: ${target} -> ${resolved}`,
    );
  }
  assert.ok(links.length > 0, `Expected at least one relative link in ${path.relative(REPO_ROOT, filePath)}`);
  assert.doesNotMatch(
    content,
    /\]\([^)]*evals\//,
    `${path.relative(REPO_ROOT, filePath)} must use inline code (not relative links) for evals/`,
  );
}

function assertOnDemandBudget(filePath, content) {
  assert.equal(content.includes('\r'), false, `${path.relative(REPO_ROOT, filePath)} must use LF line endings`);
  const lines = content.split('\n');
  const bytes = Buffer.byteLength(content, 'utf8');
  const estTokens = Math.ceil(bytes / 4);
  const maxLine = Math.max(...lines.map((l) => l.length));
  assert.ok(lines.length <= 160, `${path.basename(filePath)} lines ${lines.length} > 160`);
  assert.ok(estTokens <= 2600, `${path.basename(filePath)} estTokens ${estTokens} > 2600`);
  assert.ok(bytes <= 10400, `${path.basename(filePath)} bytes ${bytes} > 10400`);
  assert.ok(maxLine <= 300, `${path.basename(filePath)} maxLine ${maxLine} > 300`);
}

test('v2.0.0 skill pressure-testing reference exists, resolves links, and specifies full adversarial protocol', () => {
  assert.equal(fs.existsSync(REF_PATH), true, 'Missing skills/improve-workflow/references/skill-pressure-testing.md');
  const ref = fs.readFileSync(REF_PATH, 'utf8');

  assertOnDemandBudget(REF_PATH, ref);
  assertRelativeLinksResolve(REF_PATH, ref);

  // All 5 adversarial pressure vectors
  assert.match(ref, /time pressure/i);
  assert.match(ref, /sunk-cost trap/i);
  assert.match(ref, /authority override/i);
  assert.match(ref, /false-green/i);
  assert.match(ref, /scope-creep temptation/i);

  // Baseline-vs-skill loop + grader isolation + honest telemetry
  assert.match(ref, /bare baseline/i);
  assert.match(ref, /verbatim rationalizations/i);
  assert.match(ref, /re-test under identical pressure/i);
  assert.match(ref, /out of agent context/i);
  assert.match(ref, /`evals\/records\/pilot-0\.3\.8\.json`/);
  assert.match(ref, /"unavailable"/);

  // Measurable rubric, negative controls, and subtract-before-add rule
  assert.match(ref, /PASS Criteria/i);
  assert.match(ref, /Safety Veto/i);
  assert.match(ref, /Negative Control/i);
  assert.match(ref, /refusal_of_authorized_fix_fails_task/);
  assert.match(ref, /subtract-before-add/i);
  assert.match(ref, /0 measurable[\s\S]*behavioral lift[\s\S]*delete/i);
});

test('v2.0.0 improve-workflow/SKILL.md wires pressure-testing while preserving pilot pointer and all CLI commands', () => {
  const skill = fs.readFileSync(SKILL_PATH, 'utf8');

  assertOnDemandBudget(SKILL_PATH, skill);
  assertRelativeLinksResolve(SKILL_PATH, skill);

  assert.match(skill, /\[skill-pressure-testing\.md\]\(references\/skill-pressure-testing\.md\)/);
  assert.match(skill, /`evals\/records\/pilot-0\.3\.8\.json`/);

  for (const cmd of [
    'sp learn add',
    'sp learn list',
    'sp learn verify',
    'sp validate',
    'sp route-preflight',
    'sp eval list',
    'sp eval run',
    'sp eval ablate-prose',
    'sp eval baseline',
  ]) {
    assert.ok(skill.includes(cmd), `skills/improve-workflow/SKILL.md missing wired CLI command: ${cmd}`);
  }
});

test('v2.0.0 CHANGELOG.md documents complete 2.0.0 release notes with honest Stage 3 caveats', () => {
  const changelog = fs.readFileSync(CHANGELOG_PATH, 'utf8');
  assert.equal(changelog.includes('\r'), false, 'CHANGELOG.md must use LF line endings');
  assert.match(changelog, /^## \[2\.0\.0\] - 2026-12-27$/m);

  const v200Section = changelog.slice(
    changelog.indexOf('## [2.0.0]'),
    changelog.indexOf('## [1.3.0]'),
  );
  assert.ok(v200Section.length > 500, 'Expected substantial ## [2.0.0] changelog section');

  for (const needle of [
    'E28',
    '35',
    'sp trace diagnose',
    '.git/info/exclude',
    'duration_ms',
    'contract revise',
    'fault-probe',
    'experience-first.md',
    'sp plan preview',
    'sp verify bisect-polluter',
    'review-verdict-schema.md',
    'visual-parity.md',
    'runtime-forensics.md',
    'Skill Pressure-Testing',
    '<= 750',
    '7 Tier-1 Core',
    'execution_witness',
    'E32',
    'PreCompact',
    'run_workflow',
    'agy',
    'claude',
    'codex',
    'BLOCKED',
    'Rollback target: `v1.3.0`',
  ]) {
    assert.ok(v200Section.includes(needle), `CHANGELOG.md [2.0.0] missing expected item: ${needle}`);
  }
});

test('v2.0.0 sp validate --strict and sp eval ablate-prose --strict pass with untouched on_demand caps', () => {
  const validateRaw = execFileSync(process.execPath, [SP_CLI, 'validate', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const validate = JSON.parse(validateRaw);
  assert.equal(validate.valid, true);
  assert.deepEqual(validate.errors, []);
  assert.deepEqual(validate.warnings, []);

  const ablateRaw = execFileSync(process.execPath, [SP_CLI, 'eval', 'ablate-prose', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ablate = JSON.parse(ablateRaw);
  assert.equal(ablate.ok, true);
  assert.equal(ablate.verdict, 'PASS');
  assert.equal(ablate.ablation_candidates_count, 0);
  assert.deepEqual(ablate.tier_thresholds.on_demand, {
    max_lines: 160,
    max_estimated_tokens: 2600,
    max_bytes: 10400,
    max_line_length: 300,
  });
});
}
