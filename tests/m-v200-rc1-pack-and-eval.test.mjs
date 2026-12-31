import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  stageAgyBundle,
  stageClaudeBundle,
  stageCodexBundle,
  stageOpencodeBundle,
} from '../tools/lib/release/staging.mjs';
import { packageRelease } from '../tools/package-release.mjs';
import { PROSE_TIER_THRESHOLDS, runProseAblation } from '../tools/lib/prose-ablation.mjs';
import {
  SKIP_HOST_BIN_COUNT,
  resolveHostBinPolicy,
} from '../tools/run-ci-tests.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function runNpm(args, opts = {}) {
  const npmCli = path.join(
    path.dirname(process.execPath),
    process.platform === 'win32'
      ? 'node_modules/npm/bin/npm-cli.js'
      : '../lib/node_modules/npm/bin/npm-cli.js',
  );
  if (fs.existsSync(npmCli)) {
    return execFileSync(process.execPath, [npmCli, ...args], { encoding: 'utf8', ...opts });
  }
  return execFileSync('npm', args, { encoding: 'utf8', ...opts });
}

function resolveHostBin(name) {
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates =
      name === 'claude' && home
        ? [path.join(home, '.local', 'bin', 'claude.exe')]
        : name === 'agy' && localAppData
          ? [path.join(localAppData, 'agy', 'bin', 'agy.exe')]
          : [];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return name;
}

test('K1a: release staging excludes assets/banner.png across all 6 bundles and stages hooks/fast-entry.mjs when present', (t) => {
  const outDir = makeTempDir(t, 'sp-rc1-k1a-stage-');
  const pkgRes = packageRelease({ rootDir: REPO_ROOT, outDir, verifyHosts: false });
  assert.equal(pkgRes.ok, true, JSON.stringify(pkgRes.errors || pkgRes.error));

  const bundleDirs = [
    path.join(outDir, 'unified'),
    ...['claude', 'agy', 'codex', 'opencode', 'cursor'].map((h) => path.join(outDir, 'hosts', h)),
  ];
  for (const dir of bundleDirs) {
    assert.equal(fs.existsSync(path.join(dir, 'assets', 'icon.png')), true, `${dir} missing assets/icon.png`);
    assert.equal(fs.existsSync(path.join(dir, 'assets', 'banner.png')), false, `${dir} must exclude assets/banner.png`);
  }

  // Synthetic source with hooks/fast-entry.mjs verifies all 4 hook-bearing host stagers copy it.
  const synthSrc = makeTempDir(t, 'sp-rc1-k1a-fast-src-');
  fs.mkdirSync(path.join(synthSrc, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(synthSrc, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(synthSrc, 'hooks', 'fast-entry.mjs'), 'export const fast = true;\n', 'utf8');
  fs.writeFileSync(path.join(synthSrc, 'assets', 'icon.png'), 'png', 'utf8');
  fs.writeFileSync(path.join(synthSrc, 'assets', 'banner.png'), 'big-banner', 'utf8');
  fs.writeFileSync(path.join(synthSrc, 'package.json'), JSON.stringify({ name: 'stackpowers', version: '2.0.0' }), 'utf8');

  const synthOut = makeTempDir(t, 'sp-rc1-k1a-fast-out-');
  for (const [name, fn] of [
    ['claude', stageClaudeBundle],
    ['agy', stageAgyBundle],
    ['codex', stageCodexBundle],
    ['opencode', stageOpencodeBundle],
  ]) {
    const dst = path.join(synthOut, name);
    fn(synthSrc, dst, synthOut);
    assert.equal(
      fs.existsSync(path.join(dst, 'hooks', 'fast-entry.mjs')),
      true,
      `${name} stager must copy hooks/fast-entry.mjs`,
    );
    assert.equal(
      fs.existsSync(path.join(dst, 'assets', 'banner.png')),
      false,
      `${name} stager must exclude assets/banner.png`,
    );
  }
});

test('K1b: npm pack excludes tools/lib/eval/**, includes mcp_config.json, and isolated tarball install passes sp smoke checks', (t) => {
  const dryRaw = runNpm(['pack', '--dry-run', '--json'], { cwd: REPO_ROOT });
  const parsed = JSON.parse(dryRaw);
  const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const paths = new Set((info.files || []).map((f) => f.path));

  assert.equal([...paths].some((p) => p.startsWith('tools/lib/eval/')), false, 'npm tarball must exclude tools/lib/eval/**');
  assert.equal(paths.has('assets/banner.png'), false, 'npm tarball must exclude assets/banner.png');
  assert.equal(paths.has('assets/icon.png'), true, 'npm tarball must keep assets/icon.png');
  assert.equal(paths.has('mcp_config.json'), true, 'npm tarball must include mcp_config.json');
  assert.ok(info.size < 768 * 1024, `Tarball ${info.size} bytes exceeds 768 KiB`);
  assert.ok(info.entryCount < 360, `Tarball entryCount ${info.entryCount} >= 360`);

  const tmp = makeTempDir(t, 'sp-rc1-k1b-tarball-');
  const inst = path.join(tmp, 'inst');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(inst, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const packRaw = runNpm(['pack', '--pack-destination', tmp, '--json'], { cwd: REPO_ROOT });
  const packParsed = JSON.parse(packRaw);
  const packInfo = Array.isArray(packParsed) ? packParsed[0] : Object.values(packParsed)[0];
  const tgzPath = path.join(tmp, packInfo.filename);
  runNpm(['install', '--prefix', inst, '--no-save', tgzPath], { cwd: tmp, stdio: 'pipe' });

  const pkgRoot = path.join(inst, 'node_modules', 'stackpowers');
  const spCli = path.join(pkgRoot, 'bin', 'sp.mjs');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'tarball-smoke' }), 'utf8');

  for (const args of [
    ['--help'],
    ['--version'],
    ['validate', '--root', pkgRoot, '--strict', '--json'],
    ['doctor', '--repo', repo, '--json'],
  ]) {
    const res = spawnSync(process.execPath, [spCli, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, `Installed sp ${args.join(' ')} failed: ${res.stdout}\n${res.stderr}`);
  }
});

test('K2: host manifests wire stackpowers MCP server without invalid schema fields and stage mcp_config.json', (t) => {
  const agyManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(
    Object.prototype.hasOwnProperty.call(agyManifest, 'mcpServers'),
    false,
    'Antigravity plugin.json must not declare unknown mcpServers field (uses mcp_config.json)',
  );

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpConfig.mcpServers?.stackpowers?.command, 'node');
  assert.deepEqual(mcpConfig.mcpServers?.stackpowers?.args, ['${PLUGIN_ROOT}/bin/sp.mjs', 'mcp']);

  const claudeManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(claudeManifest.mcpServers?.stackpowers?.command, 'node');
  assert.deepEqual(claudeManifest.mcpServers?.stackpowers?.args, ['${CLAUDE_PLUGIN_ROOT}/bin/sp.mjs', 'mcp']);

  const codexManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(codexManifest.mcpServers, './mcp_config.json');

  const outDir = makeTempDir(t, 'sp-rc1-k2-stage-');
  const pkgRes = packageRelease({ rootDir: REPO_ROOT, outDir, verifyHosts: false });
  assert.equal(pkgRes.ok, true, JSON.stringify(pkgRes.errors || pkgRes.error));
  assert.equal(fs.existsSync(path.join(outDir, 'unified', 'mcp_config.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'agy', 'mcp_config.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'codex', 'mcp_config.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'hosts', 'claude', 'mcp_config.json')), false);

  if (process.env.SP_CI_SKIP_HOST_BIN !== '1') {
    const agyRes = spawnSync(resolveHostBin('agy'), ['plugin', 'validate', '--strict', '--json', path.join(outDir, 'hosts', 'agy')], {
      encoding: 'utf8',
    });
    if (agyRes.error?.code !== 'ENOENT') {
      assert.equal(agyRes.status, 0, agyRes.stdout + agyRes.stderr);
      const agyJson = JSON.parse(agyRes.stdout);
      assert.equal(agyJson.components?.mcpServers, 1);
      assert.deepEqual(agyJson.findings, []);
    }

    const claudeRes = spawnSync(
      resolveHostBin('claude'),
      ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', path.join(outDir, 'hosts', 'claude')],
      { encoding: 'utf8' },
    );
    if (claudeRes.error?.code !== 'ENOENT') {
      assert.equal(claudeRes.status, 0, claudeRes.stdout + claudeRes.stderr);
      const claudeJson = JSON.parse(claudeRes.stdout);
      assert.equal(claudeJson.success, true);
      assert.deepEqual(claudeJson.manifest?.errors, []);
      assert.deepEqual(claudeJson.manifest?.warnings, []);
      assert.deepEqual(claudeJson.directory?.findings, []);
      assert.equal(claudeJson.provides?.mcpServers?.[0]?.name, 'stackpowers');
    }
  }
});

test('V1a: ghost 481c5a6 stubs are purged from evals/transcripts with honest pending schema', () => {
  const dir = path.join(REPO_ROOT, 'evals', 'transcripts');
  for (const name of ['agy-session.json', 'claude-session.json', 'codex-session.json']) {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(raw, /purged-stale-481c5a6|481c5a6/i, `${name} still contains stale 481c5a6 ghost token`);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.status, 'unverified-live');
    assert.equal(parsed.verification_state, 'unverified-pending-live-run');
    assert.equal(parsed.eval_record?.verdict, 'BLOCKED');
    assert.equal(parsed.eval_record?.task_snapshot, 'unverified-pending-live-run');
    assert.equal(parsed.eval_record?.framework_revision, 'unverified-pending-live-run');
    assert.equal(parsed.eval_record?.artifact_identity, 'unverified-pending-live-run');
  }

  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  for (const host of ['agy', 'claude', 'codex']) {
    assert.equal(summary.hosts?.[host]?.transcript_status, 'unverified-pending-live-run');
  }
});

test('V1b: ablate-prose reports honest static-linter metadata while keeping strict thresholds intact', (t) => {
  const res = runProseAblation({ rootDir: REPO_ROOT, strict: true });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, 'PASS');
  assert.equal(res.mode, 'static-linter');
  assert.equal(res.tool_kind, 'static-prose-budget-and-t0-overlap-linter');
  assert.equal(res.live_ablation_executed, false);
  assert.match(res.summary, /static prose budget/i);
  assert.match(res.summary, /live_ablation_executed=false/);
  assert.match(res.arms.arm_a_full.label, /no live LLM run/i);
  assert.match(res.arms.arm_b_router_plus_t0.label, /no live LLM run/i);
  assert.match(res.arms.arm_c_minimal_rule.label, /no live LLM run/i);
  assert.deepEqual(res.tier_thresholds, PROSE_TIER_THRESHOLDS);
  assert.deepEqual(PROSE_TIER_THRESHOLDS.always_loaded, {
    max_lines: 75,
    max_estimated_tokens: 1200,
    max_bytes: 4800,
    max_line_length: 300,
  });
  assert.deepEqual(PROSE_TIER_THRESHOLDS.on_demand, {
    max_lines: 160,
    max_estimated_tokens: 2600,
    max_bytes: 10400,
    max_line_length: 300,
  });

  // Negative control: over-budget fixture still fails closed in strict mode
  const badRoot = makeTempDir(t, 'sp-rc1-v1b-bad-');
  fs.mkdirSync(path.join(badRoot, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(badRoot, 'rules', 'too-long.md'), `${Array(80).fill('rule line').join('\n')}\n`, 'utf8');
  const badRes = runProseAblation({ rootDir: badRoot, strict: true });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.exitCode, 1);
  assert.equal(badRes.mode, 'static-linter');
  assert.equal(badRes.live_ablation_executed, false);
  assert.equal(badRes.ablation_candidates_count, 1);
});

test('V1c: CI runner enforces visible host-bin policy and workflows wire host-bin + tarball smoke', () => {
  assert.equal(SKIP_HOST_BIN_COUNT, 12);

  // Required host binaries fail closed when absent
  const reqMissing = resolveHostBinPolicy({
    argv: ['--require-host-bin'],
    env: {},
    detected: { claude: false, agy: true },
  });
  assert.equal(reqMissing.ok, false);
  assert.equal(reqMissing.exitCode, 2);
  assert.deepEqual(reqMissing.missingBins, ['claude']);
  assert.match(reqMissing.error, /failing visibly instead of silently skipping 12 host-bin tests/i);

  // Env SP_REQUIRE_HOST_BIN=1 also fails closed when absent
  const envReqMissing = resolveHostBinPolicy({
    argv: [],
    env: { SP_REQUIRE_HOST_BIN: '1' },
    detected: { claude: false, agy: false },
  });
  assert.equal(envReqMissing.ok, false);
  assert.deepEqual(envReqMissing.missingBins, ['claude', 'agy']);

  // Conflicting flags fail closed
  const conflict = resolveHostBinPolicy({
    argv: ['--skip-host-bin', '--no-skip-host-bin'],
    env: {},
    detected: { claude: true, agy: true },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.exitCode, 2);

  // Present host binaries auto-run all 12 host-bin tests unless explicitly skipped
  const autoPresent = resolveHostBinPolicy({
    argv: [],
    env: {},
    detected: { claude: true, agy: true },
  });
  assert.equal(autoPresent.ok, true);
  assert.equal(autoPresent.skipHostBin, false);
  assert.equal(autoPresent.notice, null);

  // Missing binaries emit visible GitHub Actions ::warning:: instead of silent skip
  const ghMissing = resolveHostBinPolicy({
    argv: [],
    env: { GITHUB_ACTIONS: 'true' },
    detected: { claude: false, agy: false },
  });
  assert.equal(ghMissing.ok, true);
  assert.equal(ghMissing.skipHostBin, true);
  assert.match(ghMissing.notice || '', /^::warning::Skipping 12 host-bin tests/);

  // Workflows check
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /host-bin-strict:/);
  assert.match(ciYml, /--no-skip-host-bin --require-host-bin/);
  assert.match(ciYml, /SP_REQUIRE_HOST_BIN/);
  assert.match(ciYml, /tools\/lib\/eval\//);
  assert.match(ciYml, /mcp_config\.json/);

  const relYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(relYml, /Isolated npm tarball install smoke test/);
  assert.match(relYml, /'validate','--root',pkgRoot,'--strict','--json'/);
  assert.match(relYml, /'doctor','--repo',repo,'--json'/);
});
