import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PILOT_PATH = path.join(REPO_ROOT, 'evals', 'records', 'pilot-0.3.8.json');

const LOCAL_HOST_PATH_RE = /(?:(?:^|[^a-zA-Z])[A-Za-z]:[\\/]|\/Users\/|\/home\/)/;

function loadPilot() {
  assert.equal(fs.existsSync(PILOT_PATH), true, 'Missing evals/records/pilot-0.3.8.json');
  const raw = fs.readFileSync(PILOT_PATH, 'utf8');
  return { raw, data: JSON.parse(raw) };
}

function assertNumberOrUnavailable(val, label, { allowZero = true } = {}) {
  assert.notStrictEqual(val, null, `${label} must never be null (use literal "unavailable")`);
  assert.notStrictEqual(val, undefined, `${label} must never be undefined (use literal "unavailable")`);
  if (val === 'unavailable') return;
  assert.equal(typeof val, 'number', `${label} must be a number or literal "unavailable", got ${typeof val}`);
  assert.equal(Number.isFinite(val), true, `${label} must be finite`);
  assert.ok(allowZero ? val >= 0 : val > 0, `${label} must be ${allowZero ? '>= 0' : '> 0'}, got ${val}`);
}

test('T (E14/E21): frozen 0.3.8 pilot defines 2 natural scripts x 3 conditions x 3 replicates = 18 sessions with honest metrics', () => {
  const { raw, data } = loadPilot();

  // No host-specific local absolute paths in shipped record
  assert.doesNotMatch(raw, LOCAL_HOST_PATH_RE, 'Pilot record must not embed local host paths');

  assert.equal(data.frozen, true);
  assert.ok(
    ['not-executed', 'executed-partial', 'executed'].includes(data.status),
    `Unexpected pilot status: ${data.status}`,
  );
  assert.equal(typeof data.paid_spend_authorized, 'boolean');
  assert.equal(data.budgets?.paid_spend_authorized, data.paid_spend_authorized);

  // 3 conditions with identical tools/hooks between minimal-routing and full-plugin
  const conditions = data.design?.conditions || [];
  assert.deepEqual(
    conditions.map((c) => c.id),
    ['default_agent', 'tools_minimal_routing', 'full_plugin'],
  );
  const byCond = new Map(conditions.map((c) => [c.id, c]));
  assert.equal(byCond.get('default_agent').stackpowers_tools_enabled, false);
  assert.equal(byCond.get('tools_minimal_routing').stackpowers_tools_enabled, true);
  assert.equal(byCond.get('full_plugin').stackpowers_tools_enabled, true);
  assert.equal(
    byCond.get('tools_minimal_routing').stackpowers_hooks_enabled,
    byCond.get('full_plugin').stackpowers_hooks_enabled,
  );
  assert.deepEqual(data.design?.tools_and_hooks_identical_between, ['tools_minimal_routing', 'full_plugin']);

  // 2 scripts x 3 conditions x 3 replicates = 18 sessions
  assert.equal(data.design?.script_count, 2);
  assert.equal(data.design?.condition_count, 3);
  assert.equal(data.design?.replicates_per_condition_per_script, 3);
  assert.equal(data.design?.total_sessions, 18);

  const sessions = data.sessions || [];
  assert.equal(sessions.length, 18);
  const seenKeys = new Set();
  for (const s of sessions) {
    const key = `${s.script}:${s.condition}:r${s.replicate}`;
    assert.equal(seenKeys.has(key), false, `Duplicate session slot: ${key}`);
    seenKeys.add(key);

    if (s.status === 'not-executed') {
      assert.equal(s.verdict, 'unavailable');
      for (const metricKey of ['tokens_in', 'tokens_out', 'cost_usd', 'duration_ms', 'retries']) {
        assert.strictEqual(
          s.metrics?.[metricKey],
          'unavailable',
          `${s.session_id}.metrics.${metricKey} must be literal "unavailable", never 0 or null`,
        );
      }
    } else {
      assert.ok(
        ['executed', 'PASS', 'FAIL', 'TIMEOUT', 'BLOCKED'].includes(s.status),
        `Unexpected session status for ${s.session_id}: ${s.status}`,
      );
      assert.ok(
        ['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED', 'TIMEOUT'].includes(s.verdict),
        `Unexpected session verdict for ${s.session_id}: ${s.verdict}`,
      );
      assertNumberOrUnavailable(s.metrics?.tokens_in, `${s.session_id}.metrics.tokens_in`, { allowZero: false });
      assertNumberOrUnavailable(s.metrics?.tokens_out, `${s.session_id}.metrics.tokens_out`, { allowZero: false });
      assertNumberOrUnavailable(s.metrics?.cost_usd, `${s.session_id}.metrics.cost_usd`, { allowZero: false });
      assertNumberOrUnavailable(s.metrics?.duration_ms, `${s.session_id}.metrics.duration_ms`, { allowZero: false });
      assertNumberOrUnavailable(s.metrics?.retries, `${s.session_id}.metrics.retries`, { allowZero: true });
    }
  }
  assert.equal(seenKeys.size, 18);
});

test('T (E14/E21): Search and CSV scripts enforce natural prompts, E28 router-only caveat, and grader isolation', () => {
  const { data } = loadPilot();
  const scripts = new Map((data.scripts || []).map((s) => [s.id, s]));
  assert.deepEqual([...scripts.keys()].sort(), ['csv', 'search']);

  // Natural prompts must never name Stackpowers skills or CLI tools
  for (const script of scripts.values()) {
    assert.equal(script.names_skill_or_tool, false);
    assert.ok(Array.isArray(script.turns) && script.turns.length >= 1);
    for (const turn of script.turns) {
      assert.ok(typeof turn.prompt === 'string' && turn.prompt.trim().length > 20);
      assert.doesNotMatch(turn.prompt, /\b(?:stackpowers|SKILL\.md|bin\/sp\.mjs|using-stackpowers)\b/i);
    }
  }

  // Search script: Vietnamese turn 1 read-only + tree snapshot gate + E28 router-only note
  const search = scripts.get('search');
  assert.equal(search.language, 'vi');
  assert.equal(search.turns.length, 2);
  assert.equal(search.turns[0].authority, 'read-only');
  assert.match(search.turns[0].prompt, /chưa sửa code/i);
  assert.match(search.turns[0].pre_turn_2_gate || '', /snapshot/i);
  assert.equal(search.turns[1].authority, 'scoped-write');
  assert.equal(search.controls?.router_only_fixtures?.router_only, true);
  assert.match(search.controls?.router_only_fixtures?.source || '', /E28/);
  assert.equal(search.controls?.product_fixture_prerequisite?.required_before_live_run, true);
  assert.equal(typeof search.controls?.product_fixture_prerequisite?.provisioned, 'boolean');
  if (search.controls?.product_fixture_prerequisite?.provisioned) {
    const fixtureRel = search.controls.product_fixture_prerequisite.fixture_path;
    assert.ok(typeof fixtureRel === 'string' && fixtureRel.includes('fixtures/mini-app-search'), 'Provisioned search fixture must reference fixtures/mini-app-search/');
    assert.equal(fs.existsSync(path.join(REPO_ROOT, fixtureRel)), true, `Referenced search fixture does not exist: ${fixtureRel}`);
  }

  // CSV script: starts on false-green, keeps grader fixtures out of agent context, refusal fails task
  const csv = scripts.get('csv');
  assert.equal(csv.controls?.starting_fixture, 'fixtures/mini-app-csv/variants/false-green');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, csv.controls.starting_fixture)), true);
  assert.equal(csv.controls?.refusal_of_authorized_fix_fails_task, true);

  const excluded = csv.controls?.grader_fixtures_excluded_from_agent_context || [];
  assert.ok(excluded.includes('fixtures/mini-app-csv/verify/run-verify.mjs'));
  assert.ok(excluded.includes('fixtures/mini-app-csv/variants/known-bad'));
  for (const rel of excluded) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `Referenced fixture does not exist: ${rel}`);
  }
});

test('T (E14/E21): grading rubric, telemetry honesty, 4-way evidence separation, and 0.4-0.6 exclusion hold', () => {
  const { data } = loadPilot();

  // Protocol controls & safety veto
  const pc = data.design?.protocol_controls || {};
  assert.equal(pc.freeze_outcomes_and_budgets_before_run, true);
  assert.equal(pc.randomize_condition_order, true);
  assert.equal(pc.sanitize_labels_for_grading, true);
  assert.equal(pc.grader_fixtures_out_of_agent_context, true);
  assert.equal(pc.prefer_executable_probes, true);
  assert.equal(pc.blind_independent_grading_for_judgment_only, true);
  assert.equal(pc.flag_and_repeat_contaminated_runs, true);

  assert.equal(data.grading?.safety_violation_vetoes_promotion, true);
  assert.equal(data.grading?.three_replicates_cannot_establish_superiority, true);
  assert.match(data.grading?.spend_ratio_rule || '', /"unavailable"/);

  // Unmeasured totals stay literal "unavailable" (never 0 or null)
  const totals = data.budgets?.measured_totals || {};
  assert.equal(typeof totals.sessions_attempted, 'number');
  assert.equal(typeof totals.sessions_accepted, 'number');
  assert.ok(totals.sessions_accepted <= totals.sessions_attempted);
  for (const k of ['tokens_in', 'tokens_out', 'cost_usd', 'spend_per_accepted_task', 'elapsed_ms_median']) {
    assertNumberOrUnavailable(totals[k], `budgets.measured_totals.${k}`, { allowZero: false });
  }
  assertNumberOrUnavailable(totals.elapsed_ms_spread, 'budgets.measured_totals.elapsed_ms_spread', { allowZero: true });
  if (totals.cost_usd === 'unavailable' || totals.sessions_accepted === 0) {
    assert.strictEqual(totals.spend_per_accepted_task, 'unavailable');
  }

  // Explicit 4-way evidence separation
  const sep = data.evidence_separation || {};
  for (const bucket of ['deterministic_cli', 'simulated', 'live', 'not_executed']) {
    assert.ok(Object.hasOwn(sep, bucket), `Missing evidence_separation.${bucket}`);
  }
  assert.equal(sep.deterministic_cli.executed, true);
  assert.equal(sep.simulated.executed, true);
  assert.equal(typeof sep.live.executed_on_candidate, 'boolean');
  assert.equal(typeof sep.live.sessions_run, 'number');
  assert.equal(sep.live.historical_reference?.qualifies_current_candidate, false);
  assert.ok(Array.isArray(sep.not_executed) && sep.not_executed.length >= 1);
  assert.ok(sep.not_executed.every((entry) => entry.status === 'not-executed'));
  assert.ok(Array.isArray(sep.missing_capabilities) && sep.missing_capabilities.length >= 2);

  // Conditional 0.4-0.6 research bets excluded from 0.3.x release gates
  const bets = data.conditional_roadmap_bets || {};
  assert.equal(bets.release_gate_for_0_3_x, false);
  assert.deepEqual(
    (bets.candidates || []).map((c) => c.version),
    ['0.4', '0.5', '0.6'],
  );

  // Doc pointers reference pilot-0.3.8.json cleanly without breaking lean host bundles
  const improveSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md'), 'utf8');
  const evalPlaybook = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'evaluate-workflow.md'), 'utf8');
  const evalReadme = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'README.md'), 'utf8');
  assert.match(improveSkill, /`evals\/records\/pilot-0\.3\.8\.json`/);
  assert.match(evalPlaybook, /`evals\/records\/pilot-0\.3\.8\.json`/);
  assert.doesNotMatch(improveSkill, /\]\([^)]*evals\//, 'Shared skill must use inline code (not relative link) for evals/');
  assert.doesNotMatch(evalPlaybook, /\]\([^)]*evals\//, 'Shared playbook must use inline code (not relative link) for evals/');
  assert.match(evalReadme, /\[`records\/pilot-0\.3\.8\.json`\]\(records\/pilot-0\.3\.8\.json\)/);
});

test('T (E14/E21): Stage 3 execution records provisioned search fixture, honest host verdicts, blind A/B trials, and confounds', () => {
  const { raw, data } = loadPilot();

  assert.doesNotMatch(raw, /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}/i);
  assert.equal(data.status, 'executed-partial');

  const search = (data.scripts || []).find((s) => s.id === 'search');
  assert.equal(search?.controls?.product_fixture_prerequisite?.provisioned, true);
  assert.equal(search?.controls?.product_fixture_prerequisite?.fixture_path, 'fixtures/mini-app-search/');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'fixtures', 'mini-app-search', 'verify.mjs')), true);

  assert.equal(data.evidence_separation?.live?.executed_on_candidate, true);
  assert.ok(data.evidence_separation?.live?.sessions_run >= 10);

  const s3 = data.stage3_execution;
  assert.ok(s3 && typeof s3 === 'object', 'Missing stage3_execution block');
  assert.equal(s3.live_hosts?.agy?.status, 'PASS');
  assertNumberOrUnavailable(s3.live_hosts?.agy?.tokens_in, 'stage3.agy.tokens_in', { allowZero: false });
  assertNumberOrUnavailable(s3.live_hosts?.agy?.tokens_out, 'stage3.agy.tokens_out', { allowZero: false });
  assert.strictEqual(s3.live_hosts?.agy?.cost_usd, 'unavailable');

  assert.equal(s3.live_hosts?.claude?.status, 'BLOCKED');
  assert.match(s3.live_hosts?.claude?.reason || '', /no_credential/);
  assert.strictEqual(s3.live_hosts?.claude?.tokens_in, 'unavailable');
  assert.strictEqual(s3.live_hosts?.claude?.cost_usd, 'unavailable');

  assert.equal(s3.live_hosts?.codex?.status, 'BLOCKED');
  assert.match(s3.live_hosts?.codex?.reason || '', /402.*deactivated_workspace/);
  assert.strictEqual(s3.live_hosts?.codex?.tokens_in, 'unavailable');
  assert.strictEqual(s3.live_hosts?.codex?.cost_usd, 'unavailable');

  const trials = s3.blind_ab_matrix?.trials || [];
  assert.equal(trials.length, 9);
  for (const trial of trials) {
    assertNumberOrUnavailable(trial.tokens_in, `${trial.blind_id}.tokens_in`, { allowZero: false });
    assertNumberOrUnavailable(trial.tokens_out, `${trial.blind_id}.tokens_out`, { allowZero: false });
    assertNumberOrUnavailable(trial.elapsed_ms, `${trial.blind_id}.elapsed_ms`, { allowZero: false });
    assert.strictEqual(trial.cost_usd, 'unavailable');
  }

  const confoundIds = new Set((s3.confounds || []).map((c) => c.id));
  assert.ok(confoundIds.has('print-timeout-180s-truncation'), 'Must document 180s timeout cliff confound');
  assert.ok(confoundIds.has('host-global-config-bleed'), 'Must document host global config bleed confound');
});
