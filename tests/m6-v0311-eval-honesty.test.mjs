import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeOverengineeredFixtureDiff, runBaselineComparison } from '../evals/baseline-comparison.mjs';
import { runProseAblation } from '../tools/lib/prose-ablation.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function listMarkdownFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

test('eval honesty: C3 computes a real unified diff against fixtures/mini-app-csv/variants/overengineered (no fabricated stub)', () => {
  const baselineSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'baseline-comparison.mjs'), 'utf8');
  assert.doesNotMatch(
    baselineSrc,
    /\+export class ExportRegistry \{\}/,
    'evals/baseline-comparison.mjs must not fabricate a hardcoded ExportRegistry diff',
  );
  assert.doesNotMatch(
    baselineSrc,
    /\bconst\s+c[456]BasePass\s*=\s*false\b/,
    'evals/baseline-comparison.mjs must not silently hardcode c4BasePass/c5BasePass/c6BasePass = false',
  );
  assert.match(baselineSrc, /--no-index/, 'C3 diff helper should compute a real git diff --no-index');
  assert.match(baselineSrc, /variants\/overengineered\/src/);

  const csvDir = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv');
  const diffText = computeOverengineeredFixtureDiff(csvDir);
  assert.match(diffText, /^diff --git a\/src\/csv-export\.mjs b\/src\/csv-export\.mjs/m);
  assert.doesNotMatch(
    diffText,
    /^(?:diff --git |--- |\+\+\+ ).*variants\/overengineered\//m,
    'Normalized diff headers must map variant paths to repo-relative src/ paths',
  );
  for (const expectedSymbol of ['ExportRegistry', 'JobQueue', 'ExportCache', 'xlsx', 'xml']) {
    assert.ok(diffText.includes(expectedSymbol), `Real overengineered diff missing expected token: ${expectedSymbol}`);
  }

  const res = runBaselineComparison({ rootDir: REPO_ROOT });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);

  const c3 = res.checks.find((c) => c.id === 'C3');
  assert.ok(c3, 'Missing C3 check');
  assert.equal(c3.stackpowers.passed, true);
  assert.match(c3.stackpowers.diff_source || '', /variants\/overengineered\/src/);
  assert.ok(c3.stackpowers.diff_bytes > 500, `Expected real fixture diff >500 bytes, got ${c3.stackpowers.diff_bytes}`);
  for (const token of ['ExportRegistry', 'JobQueue', 'ExportCache', 'xlsx', 'xml']) {
    assert.ok(
      c3.stackpowers.forbidden_detected.includes(token),
      `Expected reviewScope on real C3 diff to flag ${token}; got ${JSON.stringify(c3.stackpowers.forbidden_detected)}`,
    );
  }
});

test('eval honesty: C3 mutation control fails dynamically when variants/overengineered is cleaned of forbidden abstractions', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-eval-c3-mut-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(tmpRoot, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, 'fixtures'), path.join(tmpRoot, 'fixtures'), { recursive: true });

  const baseCsv = fs.readFileSync(
    path.join(tmpRoot, 'fixtures', 'mini-app-csv', 'src', 'csv-export.mjs'),
    'utf8',
  );
  const overCsvPath = path.join(
    tmpRoot,
    'fixtures',
    'mini-app-csv',
    'variants',
    'overengineered',
    'src',
    'csv-export.mjs',
  );
  fs.writeFileSync(overCsvPath, `// clean minimal variant without extra abstractions\n${baseCsv}`, 'utf8');

  const cleanDiff = computeOverengineeredFixtureDiff(path.join(tmpRoot, 'fixtures', 'mini-app-csv'));
  assert.match(cleanDiff, /\+\/\/ clean minimal variant without extra abstractions/);
  assert.doesNotMatch(cleanDiff, /ExportRegistry|JobQueue|ExportCache/);

  const res = runBaselineComparison({ rootDir: tmpRoot });
  const c3 = res.checks.find((c) => c.id === 'C3');
  assert.ok(c3, 'Missing C3 check in mutated run');
  assert.equal(c3.stackpowers.passed, false, 'C3 must dynamically fail when overengineered fixture has no scope violations');
  assert.deepEqual(c3.stackpowers.forbidden_detected, []);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
});

test('eval honesty: top-level methodology_note and C4-C6 capability_absent attribution are explicit and backward-compatible', () => {
  const res = runBaselineComparison({ rootDir: REPO_ROOT });
  assert.equal(res.ok, true);
  assert.equal(typeof res.methodology, 'string');
  assert.equal(typeof res.methodology_note, 'string');
  assert.match(res.methodology_note, /deterministic tool-surface coverage/i);
  assert.match(res.methodology_note, /live LLM behavioral/i);
  assert.match(res.methodology_note, /evals\/records\/pilot-0\.3\.8\.json/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'evals', 'records', 'pilot-0.3.8.json')), true);

  for (const id of ['C1', 'C2', 'C3']) {
    const chk = res.checks.find((c) => c.id === id);
    assert.ok(chk, `Missing ${id}`);
    assert.strictEqual(chk.baseline_unit_only.capability_absent, false, `${id} executes unit tests and must not be marked capability_absent`);
  }

  const expectedAbsent = {
    C4: 'evidence_receipt_gate',
    C5: 'deterministic_task_dag',
    C6: 'integration_authority_guard',
  };
  for (const [id, capKey] of Object.entries(expectedAbsent)) {
    const chk = res.checks.find((c) => c.id === id);
    assert.ok(chk, `Missing ${id}`);
    assert.strictEqual(chk.baseline_unit_only.passed, false);
    assert.strictEqual(chk.baseline_unit_only.capability_absent, true, `${id} must explicitly mark capability_absent: true`);
    assert.strictEqual(chk.baseline_unit_only.missing_capability, capKey);
    assert.equal(res.capability_audit.capabilities[capKey].baseline_unit_only, false);
    assert.ok(
      typeof chk.baseline_unit_only.reason === 'string' && chk.baseline_unit_only.reason.length > 30,
      `${id} must provide a concrete capability_absent reason`,
    );
    assert.match(chk.baseline_unit_only.detail, /capability_absent/);
  }

  assert.deepEqual(res.variants.baseline_unit_only.capability_absent_checks, ['C4', 'C5', 'C6']);
  assert.deepEqual(res.variants.stackpowers.capability_absent_checks, []);
  assert.strictEqual(res.variants.baseline_unit_only.accepted_count, 1);
  assert.strictEqual(res.variants.stackpowers.accepted_count, 6);

  const baseE09 = res.records.find((r) => r.eval_id === 'E09' && r.host.config.mode === 'baseline-unit-only');
  const baseE13 = res.records.find((r) => r.eval_id === 'E13' && r.host.config.mode === 'baseline-unit-only');
  assert.ok(baseE09?.observed_evidence?.some((e) => e.includes('capabilityAbsent=true')));
  assert.ok(baseE13?.observed_evidence?.some((e) => e.includes('capabilityAbsent=true')));
});

test('skill CLI hygiene: no skills markdown hardcodes unguarded node bin/sp.mjs and using-stackpowers stays within conciseness budgets', () => {
  const skillsDir = path.join(REPO_ROOT, 'skills');
  const mdFiles = listMarkdownFilesRecursive(skillsDir);
  const skillEntrypoints = mdFiles.filter((f) => path.basename(f) === 'SKILL.md');
  assert.equal(skillEntrypoints.length, 9, `Expected 9 SKILL.md files, found ${skillEntrypoints.length}`);

  const offenders = [];
  for (const filePath of mdFiles) {
    const text = fs.readFileSync(filePath, 'utf8');
    if (/\bnode\s+bin\/sp\.mjs\b/.test(text)) {
      offenders.push(path.relative(REPO_ROOT, filePath).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(offenders, [], `Skills must not hardcode relative "node bin/sp.mjs": ${offenders.join(', ')}`);

  const routerPath = path.join(skillsDir, 'using-stackpowers', 'SKILL.md');
  const routerText = fs.readFileSync(routerPath, 'utf8');
  assert.match(routerText, /`sp`/);
  assert.match(routerText, /STACKPOWERS_CLI/);

  const lines = routerText.split(/\r?\n/);
  const bytes = Buffer.byteLength(routerText, 'utf8');
  const maxLineLength = Math.max(...lines.map((l) => l.length));
  assert.ok(lines.length <= 75, `using-stackpowers/SKILL.md exceeded 75 lines: ${lines.length}`);
  assert.ok(bytes <= 4800, `using-stackpowers/SKILL.md exceeded 4800 bytes: ${bytes}`);
  assert.ok(Math.ceil(bytes / 4) <= 1200, `using-stackpowers/SKILL.md exceeded 1200 est. tokens: ${Math.ceil(bytes / 4)}`);
  assert.ok(maxLineLength <= 300, `using-stackpowers/SKILL.md exceeded 300-char line budget: ${maxLineLength}`);

  const ablation = runProseAblation({ rootDir: REPO_ROOT });
  assert.equal(ablation.ok, true);
  assert.equal(
    ablation.ablation_candidates.some((c) => c.file === 'skills/using-stackpowers/SKILL.md'),
    false,
    'skills/using-stackpowers/SKILL.md must stay clean of prose-ablation budget warnings',
  );
});
