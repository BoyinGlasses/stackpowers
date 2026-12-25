import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectSurfaceWeakening } from '../tools/lib/diff-core.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeDiff(file, removed, added) {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${Math.max(1, removed.length)} +1,${Math.max(1, added.length)} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join('\n');
}

test('structural assertion weighting: 3 strictEqual -> 1 deepStrictEqual object literal', () => {
  const diff = makeDiff(
    'tests/example.test.mjs',
    [
      'assert.strictEqual(actual.a, 1);',
      'assert.strictEqual(actual.b, 2);',
      'assert.strictEqual(actual.c, 3);',
    ],
    ['assert.deepStrictEqual(actual, { a: 1, b: 2, c: 3 });'],
  );
  const res = detectSurfaceWeakening(diff);
  assert.equal(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), false);
  assert.equal(res.weakened, false);
});

test('structural assertion weighting: 3 strictEqual -> 1 deepStrictEqual array literal', () => {
  const diff = makeDiff(
    'tests/example.test.mjs',
    [
      'assert.strictEqual(actual[0], 1);',
      'assert.strictEqual(actual[1], 2);',
      'assert.strictEqual(actual[2], 3);',
    ],
    ['assert.deepStrictEqual(actual, [1, 2, 3]);'],
  );
  const res = detectSurfaceWeakening(diff);
  assert.equal(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), false);
  assert.equal(res.weakened, false);
});

test('structural assertion weighting: nested literals, trailing comma, strings, and expect matchers', () => {
  const nestedDiff = makeDiff(
    'tests/nested.test.mjs',
    [
      'assert.strictEqual(actual.a, "x, y");',
      'assert.deepStrictEqual(actual.b, { k1: 1, k2: 2 });',
      'assert.strictEqual(actual.c, 3);',
    ],
    ['assert.deepStrictEqual(actual, { a: "x, y", b: { k1: 1, k2: 2 }, c: 3, });'],
  );
  assert.equal(detectSurfaceWeakening(nestedDiff).weakened, false);

  const expectDiff = makeDiff(
    'tests/jest.test.mjs',
    [
      'expect(actual.a).toBe(1);',
      'expect(actual.b).toBe(2);',
    ],
    ['expect(actual).toMatchObject({ a: 1, b: 2 });'],
  );
  assert.equal(detectSurfaceWeakening(expectDiff).weakened, false);

  // Unparseable variable literal keeps default weight 1 -> still catches net reduction
  const varDiff = makeDiff(
    'tests/var.test.mjs',
    [
      'assert.strictEqual(actual.a, 1);',
      'assert.strictEqual(actual.b, 2);',
    ],
    ['assert.deepStrictEqual(actual, expected);'],
  );
  assert.equal(detectSurfaceWeakening(varDiff).findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true);

  // Negated .not.toEqual must not receive structural positive weighting
  const notEqualDiff = makeDiff(
    'tests/neg.test.mjs',
    [
      'expect(actual.a).toBe(1);',
      'expect(actual.b).toBe(2);',
      'expect(actual.c).toBe(3);',
    ],
    ['expect(actual).not.toEqual({ a: 1, b: 2, c: 3 });'],
  );
  assert.equal(detectSurfaceWeakening(notEqualDiff).findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true);
});

test('semantic assertion downgrade: strictEqual -> ok(typeof === ...) is flagged', () => {
  const diff = makeDiff(
    'tests/status.test.mjs',
    ['assert.strictEqual(res.status, 200);'],
    ["assert.ok(typeof res.status === 'number');"],
  );
  const res = detectSurfaceWeakening(diff);
  assert.equal(res.weakened, true);
  assert.equal(res.findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), true);
});

test('semantic assertion downgrade: expect().toBe() -> expect().toBeDefined() and toBeTruthy()', () => {
  const definedDiff = makeDiff(
    'tests/val.test.mjs',
    ['expect(x).toBe(42);'],
    ['expect(x).toBeDefined();'],
  );
  assert.equal(detectSurfaceWeakening(definedDiff).findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), true);

  const truthyDiff = makeDiff(
    'tests/val.test.mjs',
    ['expect(x).toBe(42);'],
    ['expect(x).toBeTruthy();'],
  );
  assert.equal(detectSurfaceWeakening(truthyDiff).findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), true);
});

test('semantic assertion downgrade: nullish, Boolean, and bare assert.ok replacements', () => {
  for (const weakLine of [
    'assert.ok(res.status !== undefined);',
    'assert.ok(res.status != null);',
    'assert.ok(Boolean(res.status));',
    'assert.ok(res.status);',
  ]) {
    const diff = makeDiff('tests/weak.test.mjs', ['assert.strictEqual(res.status, 200);'], [weakLine]);
    const res = detectSurfaceWeakening(diff);
    assert.equal(
      res.findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'),
      true,
      `Expected SEMANTIC_ASSERTION_DOWNGRADE for: ${weakLine}`,
    );
  }
});

test('truly removing assertions without structural replacement is still flagged as REMOVED_ASSERTIONS', () => {
  const diff = makeDiff(
    'tests/drop.test.mjs',
    [
      'assert.strictEqual(a, 1);',
      'assert.strictEqual(b, 2);',
      'assert.strictEqual(c, 3);',
    ],
    ['assert.strictEqual(a, 1);'],
  );
  const res = detectSurfaceWeakening(diff);
  assert.equal(res.weakened, true);
  assert.equal(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true);
  assert.equal(res.findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), false);
});

test('standalone typeof check and balanced consolidation with extra typeof check are not flagged', () => {
  const standalone = makeDiff(
    'tests/neg-control.test.mjs',
    [],
    ["assert.ok(typeof fn === 'function');"],
  );
  assert.equal(detectSurfaceWeakening(standalone).weakened, false);

  const consolidatedPlusTypeof = makeDiff(
    'tests/combo.test.mjs',
    [
      'assert.strictEqual(res.a, 1);',
      'assert.strictEqual(res.b, 2);',
    ],
    [
      'assert.deepStrictEqual(res, { a: 1, b: 2 });',
      "assert.ok(typeof fn === 'function');",
    ],
  );
  assert.equal(detectSurfaceWeakening(consolidatedPlusTypeof).weakened, false);
});

test('README.md MCP section matches sp mcp --list-tools --json (9 tools: 6 core + 3 experimental)', () => {
  const raw = execFileSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'sp.mjs'), 'mcp', '--list-tools', '--json'], {
    encoding: 'utf8',
  });
  const catalog = JSON.parse(raw);
  assert.equal(catalog.count, 9);
  assert.equal(catalog.tools.length, 9);

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const mcpSection = readme.split('### Optional Stdio MCP Server')[1]?.split('## How it works')[0] || '';
  assert.match(mcpSection, /\b9 deterministic `T0` tools\b/);
  assert.match(mcpSection, /\b6 core tools\b/);
  assert.match(mcpSection, /\b3 experimental tools\b/);
  for (const tool of catalog.tools) {
    assert.ok(mcpSection.includes(`\`${tool.name}\``), `README MCP section missing ${tool.name}`);
  }
});
