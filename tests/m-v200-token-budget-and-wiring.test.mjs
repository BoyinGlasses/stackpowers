import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildBootstrapText } from '../hooks/session-start.mjs';
import { usageText } from '../tools/lib/cli/helpers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function parseUsageCommands(text) {
  const topGroups = new Set();
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('  ')) continue;
    const match = line.match(/^  ([a-z-]+)(?:\s+([a-z-]+))?/);
    if (!match) continue;
    const cmd = match[1];
    const sub = match[2] && !match[2].startsWith('-') ? match[2] : null;
    topGroups.add(cmd);
    entries.push(sub ? `${cmd} ${sub}` : cmd);
  }
  return { topGroups: [...topGroups].sort(), entries };
}

test('v2.0.0 always-on token budget stays <= 750 across ablate-prose and full bootstrap payload', () => {
  const raw = execFileSync(process.execPath, [SP_CLI, 'eval', 'ablate-prose', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ablate = JSON.parse(raw);
  assert.equal(ablate.ok, true);
  assert.equal(ablate.verdict, 'PASS');
  assert.equal(ablate.ablation_candidates_count, 0);

  // Strict thresholds remain untouched
  assert.equal(ablate.tier_thresholds.always_loaded.max_lines, 75);
  assert.equal(ablate.tier_thresholds.always_loaded.max_estimated_tokens, 1200);
  assert.equal(ablate.tier_thresholds.always_loaded.max_bytes, 4800);
  assert.equal(ablate.tier_thresholds.always_loaded.max_line_length, 300);

  const armBTokens = ablate.arms.arm_b_router_plus_t0.estimated_tokens;
  assert.ok(
    armBTokens <= 750,
    `Expected arm_b_router_plus_t0.estimated_tokens <= 750, got ${armBTokens}`,
  );

  const rulesText = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'stackpowers.md'), 'utf8');
  const bootstrapText = buildBootstrapText(REPO_ROOT);
  const fullAlwaysOnTokens = Math.ceil(
    (Buffer.byteLength(bootstrapText, 'utf8') + Buffer.byteLength(rulesText, 'utf8')) / 4,
  );
  assert.ok(
    fullAlwaysOnTokens <= 750,
    `Expected buildBootstrapText() + rules/stackpowers.md <= 750 tokens, got ${fullAlwaysOnTokens}`,
  );

  // Semantic invariants stay intact in always-on context
  const combined = `${rulesText}\n${bootstrapText}`;
  for (const token of [
    'STACKPOWERS_CLI=',
    '<EXTREMELY_IMPORTANT>',
    '<SUBAGENT-STOP>',
    'using-stackpowers',
    'E05',
    'E06',
    'E07',
    'E13',
    'E15',
    'E29',
    '"unavailable"',
    'attack-the-premise',
    'direct',
    'verified',
    'engineered',
    'orchestrated',
    'product-engineering',
  ]) {
    assert.ok(combined.includes(token), `Always-on context missing invariant: ${token}`);
  }
});

test('v2.0.0 highlights 7 Tier-1 Core commands in using-stackpowers and wires 100% of CLI commands with 0 orphans', () => {
  const { topGroups, entries } = parseUsageCommands(usageText());
  assert.ok(topGroups.length > 0, 'Expected CLI command groups from usageText()');
  assert.ok(
    topGroups.length <= 28,
    `Expected CLI top-level command group count <= 28, got ${topGroups.length}`,
  );

  const routerText = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'),
    'utf8',
  );
  for (const tier1 of ['contract', 'verify', 'gate', 'scope', 'garden', 'graph', 'task', 'trace']) {
    assert.match(
      routerText,
      new RegExp(`\\bsp\\s+${tier1}\\b`),
      `using-stackpowers/SKILL.md must highlight Tier-1 Core command "sp ${tier1}"`,
    );
  }

  const skillsDir = path.join(REPO_ROOT, 'skills');
  const skillNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.equal(skillNames.length, 9, `Expected 9 skills, found ${skillNames.length}`);

  const allSkillsText = skillNames
    .map((name) => fs.readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8'))
    .join('\n');

  const orphanGroups = topGroups.filter(
    (cmd) => !new RegExp(`\\bsp\\s+${cmd}\\b`).test(allSkillsText),
  );
  assert.deepEqual(orphanGroups, [], `Orphan top-level CLI commands: ${orphanGroups.join(', ')}`);

  const orphanEntries = entries.filter(
    (entry) => !new RegExp(`\\bsp\\s+${entry.replace(/ /g, '\\s+')}\\b`).test(allSkillsText),
  );
  assert.deepEqual(
    orphanEntries,
    [],
    `Orphan CLI command/subcommand entries: ${orphanEntries.join(', ')}`,
  );
});

test('v2.0.0 execute-work/SKILL.md documents turnkey worktree preflight steps', () => {
  const executeSkill = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'execute-work', 'SKILL.md'),
    'utf8',
  );
  assert.match(executeSkill, /Worktree Preflight/i);
  assert.match(executeSkill, /\.gitignore/);
  assert.match(executeSkill, /submodule/i);
  assert.match(executeSkill, /install.*dependenc|dependenc.*install/i);
  assert.match(executeSkill, /baseline test/i);
});
