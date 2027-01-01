// Consolidated domain test suite: manifest-and-ci-packaging.test.mjs
// Merged from: m1-manifest.test.mjs, m-v040-ci-packaging.test.mjs, m-v112-ci-and-shell-split.test.mjs, m-v200-rc1-pack-and-eval.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as shellAnalyzer from '../hooks/lib/shell-analyzer.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { PROSE_TIER_THRESHOLDS, runProseAblation } from '../tools/lib/prose-ablation.mjs';
import {
  stageAgyBundle,
  stageClaudeBundle,
  stageCodexBundle,
  stageOpencodeBundle,
} from '../tools/lib/release/staging.mjs';
import { resolveDirectExecutableFromShim } from '../tools/lib/trigger/probe.mjs';
import { packageRelease } from '../tools/package-release.mjs';
import {
  buildTestArgs,
  buildTestEnv,
  resolveHostBinPolicy,
  SKIP_HOST_BIN_COUNT,
  SKIP_HOST_BIN_PATTERN,
} from '../tools/run-ci-tests.mjs';

// ============================================================================
// Section: m1-manifest.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function makeTempBundleCopy(label) {
  const tmpDir = path.join(REPO_ROOT, '.stackpowers', 'runs', `test-manifest-${label}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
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

test('sp validate --strict --json passes on repository root', () => {
  const res = runSp(['validate', '--strict', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.warnings, []);
  assert.ok(parsed.skillsCount >= 1);
  assert.ok(parsed.capabilitiesCount >= 10);
});

test('E23: sp validate detects broken markdown reference and broken registry path', () => {
  const tmpDir = makeTempBundleCopy('e23');
  try {
    const skillFile = path.join(tmpDir, 'skills', 'using-stackpowers', 'SKILL.md');
    fs.appendFileSync(skillFile, '\n- [Missing Ref](references/does-not-exist.md)\n');

    const regFile = path.join(tmpDir, 'registry', 'capabilities.json');
    const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    reg.capabilities[0].path = 'skills/using-stackpowers/MISSING.md';
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.valid, false);
    const codes = new Set(parsed.errors.map((e) => e.code));
    assert.ok(codes.has('E23_BROKEN_MD_LINK'));
    assert.ok(codes.has('E23_BROKEN_CAPABILITY_PATH'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sp validate rejects extra YAML frontmatter keys, unsafe bash hooks, root AGENTS.md, and missing Codex hook path', () => {
  const tmpDir = makeTempBundleCopy('frontmatter-hooks');
  try {
    const skillFile = path.join(tmpDir, 'skills', 'using-stackpowers', 'SKILL.md');
    const originalSkill = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(
      skillFile,
      originalSkill.replace('description:', 'routes: [feature]\ndescription:'),
    );

    const claudeHooks = path.join(tmpDir, 'hooks', 'hooks.json');
    fs.writeFileSync(
      claudeHooks,
      JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'bash hooks/session-start.sh' }] }],
        },
      }),
    );

    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# root rule not allowed\n');

    const codexManifest = path.join(tmpDir, '.codex-plugin', 'plugin.json');
    const codex = JSON.parse(fs.readFileSync(codexManifest, 'utf8'));
    const portable = path.join(tmpDir, 'plugin.json');
    const shared = JSON.parse(fs.readFileSync(portable, 'utf8'));
    shared.extensions = { 'com.openai': {} };
    fs.writeFileSync(portable, JSON.stringify(shared));
    delete codex.hooks;
    fs.writeFileSync(codexManifest, JSON.stringify(codex, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    const codes = new Set(parsed.errors.map((e) => e.code));
    assert.ok(codes.has('SKILL_FORBIDDEN_FRONTMATTER_KEYS'));
    assert.ok(codes.has('HOOK_UNSAFE_SHELL'));
    assert.ok(codes.has('FORBIDDEN_ROOT_RULE_FILE'));
    assert.ok(codes.has('CODEX_HOOKS_PATH'));
    assert.ok(codes.has('CODEX_HOOKS_OVERRIDE'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2-M5 CLI dispatch enforces subcommands, unknown-subcommand errors, eval help/list, and unknown-command exit 2', () => {
  for (const cmd of ['scope', 'verify', 'checkpoint', 'context', 'budget', 'integration', 'eval']) {
    const bare = runSp([cmd, '--json']);
    assert.equal(bare.status, 2, `Expected exit 2 for bare command ${cmd}`);
    const bareParsed = JSON.parse(bare.stdout);
    assert.equal(bareParsed.ok, false);
    assert.equal(bareParsed.command, cmd);
    assert.match(bareParsed.error || bareParsed.message || '', /requires a subcommand/i);

    const badSub = runSp([cmd, 'unknown-subcommand', '--json']);
    assert.equal(badSub.status, 2, `Expected exit 2 for unknown ${cmd} subcommand`);
    const badSubParsed = JSON.parse(badSub.stdout);
    assert.equal(badSubParsed.ok, false);
    assert.match(badSubParsed.error || '', new RegExp(`Unknown ${cmd} subcommand`, 'i'));
  }

  for (const cutCmd of ['task', 'graph', 'swarm', 'arena']) {
    const removed = runSp([cutCmd, '--json']);
    assert.equal(removed.status, 2, `Expected exit 2 for removed command ${cutCmd}`);
    const removedParsed = JSON.parse(removed.stdout);
    assert.equal(removedParsed.ok, false);
    assert.match(removedParsed.error || '', /Unknown command/i);
  }

  const evalHelp = runSp(['eval', '--help', '--json']);
  assert.equal(evalHelp.status, 0, evalHelp.stdout + evalHelp.stderr);
  const evalHelpParsed = JSON.parse(evalHelp.stdout);
  assert.equal(evalHelpParsed.ok, true);
  assert.equal(evalHelpParsed.command, 'eval');
  assert.match(evalHelpParsed.usage || '', /eval run/);

  const evalList = runSp(['eval', 'list', '--json']);
  assert.equal(evalList.status, 0, evalList.stdout + evalList.stderr);
  const evalListParsed = JSON.parse(evalList.stdout);
  assert.equal(evalListParsed.ok, true);

  const unknownCmd = runSp(['unknown-command', '--json']);
  assert.equal(unknownCmd.status, 2);
  const unknownCmdParsed = JSON.parse(unknownCmd.stdout);
  assert.equal(unknownCmdParsed.ok, false);
  assert.match(unknownCmdParsed.error || '', /Unknown command/i);
});

test('live host validators (claude & agy) succeed when binaries exist', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, () => {
  const claudeRes = (() => {
    try {
      const out = execFileSync('claude', ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', REPO_ROOT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
    }
  })();
  assert.equal(claudeRes.status, 0, claudeRes.out);

  const agyRes = (() => {
    try {
      const out = execFileSync('agy', ['plugin', 'validate', '--json', REPO_ROOT], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status ?? 1, out: (err.stdout || '') + (err.stderr || '') };
    }
  })();
  assert.equal(agyRes.status, 0, agyRes.out);
});

test('Hardening: sp validate rejects broken marketplace sources, broken rules links, powershell/pwsh hooks, and invalid templates', () => {
  const tmpDir = makeTempBundleCopy('hardening-validate');
  try {
    // 1. Broken .claude-plugin/marketplace.json local source
    const claudeMktPath = path.join(tmpDir, '.claude-plugin', 'marketplace.json');
    const claudeMkt = JSON.parse(fs.readFileSync(claudeMktPath, 'utf8'));
    claudeMkt.plugins[0].source = './nonexistent-plugin-dir';
    fs.writeFileSync(claudeMktPath, JSON.stringify(claudeMkt, null, 2));

    // 2. Broken .agents/plugins/marketplace.json local source
    const codexMktPath = path.join(tmpDir, '.agents', 'plugins', 'marketplace.json');
    const codexMkt = JSON.parse(fs.readFileSync(codexMktPath, 'utf8'));
    codexMkt.plugins[0].source = { source: 'url', url: './nonexistent-codex-plugin' };
    fs.writeFileSync(codexMktPath, JSON.stringify(codexMkt, null, 2));

    // 3. Broken markdown link in rules/stackpowers.md
    fs.appendFileSync(path.join(tmpDir, 'rules', 'stackpowers.md'), '\n- [Ghost](../skills/ghost/SKILL.md)\n');

    // 4. powershell and pwsh hook commands
    fs.writeFileSync(
      path.join(tmpDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: 'startup', hooks: [{ type: 'command', command: 'powershell -Command "node hooks/session-start.mjs"' }] },
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'hooks.json'),
      JSON.stringify({
        'stackpowers-session-start': {
          SessionStart: [{ command: 'pwsh -c "node hooks/session-start.mjs"' }],
        },
      }),
    );

    // 5. Invalid template schema alignment in templates/contract.json
    const tplContractPath = path.join(tmpDir, 'templates', 'contract.json');
    const tplContract = JSON.parse(fs.readFileSync(tplContractPath, 'utf8'));
    delete tplContract.acceptance;
    tplContract.endpoint = 'invalid-endpoint';
    fs.writeFileSync(tplContractPath, JSON.stringify(tplContract, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    const errors = parsed.errors;

    assert.ok(
      errors.some((e) => e.code === 'E23_BROKEN_MARKETPLACE_SOURCE' && e.file === '.claude-plugin/marketplace.json'),
      'Expected broken .claude-plugin/marketplace.json source error',
    );
    assert.ok(
      errors.some((e) => e.code === 'E23_BROKEN_MARKETPLACE_SOURCE' && e.file === '.agents/plugins/marketplace.json'),
      'Expected broken .agents/plugins/marketplace.json source error',
    );
    assert.ok(
      errors.some((e) => e.code === 'E23_BROKEN_MD_LINK' && e.file === 'rules/stackpowers.md'),
      'Expected broken markdown link in rules/stackpowers.md',
    );
    assert.ok(
      errors.some((e) => e.code === 'HOOK_UNSAFE_SHELL' && e.file === 'hooks/hooks.json'),
      'Expected powershell rejection in hooks/hooks.json',
    );
    assert.ok(
      errors.some((e) => e.code === 'HOOK_UNSAFE_SHELL' && e.file === 'hooks.json'),
      'Expected pwsh rejection in hooks.json',
    );
    assert.ok(
      errors.some((e) => e.code === 'TEMPLATE_SCHEMA_INVALID' && e.file === 'templates/contract.json'),
      'Expected TEMPLATE_SCHEMA_INVALID for templates/contract.json',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Iteration 3 hardening: sp validate rejects cmd/wsl hooks, file marketplace sources, and invalid evidence-receipt template', () => {
  const tmpDir = makeTempBundleCopy('iter3-validate');
  try {
    // 1. cmd.exe and wsl hook commands rejected
    fs.writeFileSync(
      path.join(tmpDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: 'startup', hooks: [{ type: 'command', command: 'cmd.exe /c node hooks/session-start.mjs' }] },
          ],
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'hooks.json'),
      JSON.stringify({
        'stackpowers-session-start': {
          SessionStart: [{ command: 'wsl node hooks/session-start.mjs' }],
        },
      }),
    );

    // 2. Local marketplace source pointing to a file (not directory) rejected
    const claudeMktPath = path.join(tmpDir, '.claude-plugin', 'marketplace.json');
    const claudeMkt = JSON.parse(fs.readFileSync(claudeMktPath, 'utf8'));
    claudeMkt.plugins[0].source = './README.md';
    fs.writeFileSync(claudeMktPath, JSON.stringify(claudeMkt, null, 2));

    const codexMktPath = path.join(tmpDir, '.agents', 'plugins', 'marketplace.json');
    const codexMkt = JSON.parse(fs.readFileSync(codexMktPath, 'utf8'));
    codexMkt.plugins[0].source = { source: 'url', url: './README.md' };
    fs.writeFileSync(codexMktPath, JSON.stringify(codexMkt, null, 2));

    // 3. Invalid field types in templates/evidence-receipt.json rejected
    const tplReceiptPath = path.join(tmpDir, 'templates', 'evidence-receipt.json');
    const tplReceipt = JSON.parse(fs.readFileSync(tplReceiptPath, 'utf8'));
    tplReceipt.contract_revision = 'not-an-integer';
    tplReceipt.properties = [];
    tplReceipt.verifier = {};
    tplReceipt.artifacts = [123];
    fs.writeFileSync(tplReceiptPath, JSON.stringify(tplReceipt, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const errors = JSON.parse(res.stdout).errors;

    assert.ok(errors.some((e) => e.code === 'HOOK_UNSAFE_SHELL' && e.file === 'hooks/hooks.json'));
    assert.ok(errors.some((e) => e.code === 'HOOK_UNSAFE_SHELL' && e.file === 'hooks.json'));
    assert.ok(
      errors.some((e) => e.code === 'E23_BROKEN_MARKETPLACE_SOURCE' && e.file === '.claude-plugin/marketplace.json'),
    );
    assert.ok(
      errors.some((e) => e.code === 'E23_BROKEN_MARKETPLACE_SOURCE' && e.file === '.agents/plugins/marketplace.json'),
    );
    assert.ok(
      errors.some(
        (e) => e.code === 'TEMPLATE_SCHEMA_INVALID' && e.file === 'templates/evidence-receipt.json' && e.message.includes('contract_revision'),
      ),
    );
    assert.ok(
      errors.some(
        (e) => e.code === 'TEMPLATE_SCHEMA_INVALID' && e.file === 'templates/evidence-receipt.json' && e.message.includes('properties'),
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-5 / E23: sp validate scans CHANGELOG.md, docs, adapters, evals, integrations, and templates for broken links and blocks untrusted CWD hooks', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m1-e23-all-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));

  fs.cpSync(REPO_ROOT, tmpDir, {
    recursive: true,
    filter: (p) => {
      const rel = path.relative(REPO_ROOT, p).split(path.sep);
      return !rel.some((seg) => ['.git', '.stackpowers', 'dist', 'node_modules'].includes(seg)) &&
        !p.includes(`${path.sep}.agents${path.sep}teamwork`);
    },
  });

  const targets = [
    ['CHANGELOG.md', '\n- [Broken Changelog](docs/missing-changelog-ref.md)\n'],
    ['docs/architecture.md', '\n- [Broken Doc](../missing-doc-ref.md)\n'],
    ['adapters/MATRIX.md', '\n- [Broken Matrix](../missing-matrix-ref.md)\n'],
    ['evals/README.md', '\n- [Broken Eval](missing-eval-ref.json)\n'],
    ['integrations/README.md', '\n- [Broken Integration](missing-integration-ref.md)\n'],
    ['templates/checkpoint.md', '\n- [Broken Template](../missing-template-ref.md)\n'],
  ];
  for (const [relFile, line] of targets) {
    fs.appendFileSync(path.join(tmpDir, relFile), line, 'utf8');
  }

  fs.writeFileSync(
    path.join(tmpDir, 'hooks.json'),
    JSON.stringify({
      'stackpowers-session-start': {
        SessionStart: [
          {
            type: 'command',
            command: "node -e \"for(var d of[process.env.AGY_PLUGIN_ROOT,'.']){}\"",
            timeout: 5,
          },
        ],
      },
    }),
    'utf8',
  );

  const res = runSp(['validate', '--root', tmpDir, '--strict', '--json']);
  assert.equal(res.status, 1);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.valid, false);

  for (const [relFile] of targets) {
    assert.ok(
      parsed.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK' && e.file === relFile),
      `Expected E23_BROKEN_MD_LINK for ${relFile}, got: ${JSON.stringify(parsed.errors)}`,
    );
  }
  assert.ok(
    parsed.errors.some((e) => e.code === 'HOOK_UNTRUSTED_CWD' && e.file === 'hooks.json'),
    `Expected HOOK_UNTRUSTED_CWD for hooks.json, got: ${JSON.stringify(parsed.errors)}`,
  );
});

test('P1-4 / P1-5 / P2-5: LICENSE, OpenCode plugin MIT attribution, package.json test scripts, and .gitattributes LF hygiene', () => {
  const license = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /Third-Party Notices/);
  assert.match(license, /obra\/superpowers/);
  assert.match(license, /Copyright \(c\) 2025 Jesse Vincent/);

  const opencodePlugin = fs.readFileSync(path.join(REPO_ROOT, '.opencode', 'plugins', 'stackpowers.js'), 'utf8');
  assert.match(opencodePlugin, /obra\/superpowers/);
  assert.match(opencodePlugin, /Copyright \(c\) 2025 Jesse Vincent/);
  assert.match(opencodePlugin, /MIT License/);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node tools/run-ci-tests.mjs --suite all --no-skip-host-bin');
  assert.equal(pkg.scripts['test:unit'], 'node tools/run-ci-tests.mjs --suite unit --no-skip-host-bin');
  assert.equal(pkg.scripts['test:e2e'], 'node tools/run-ci-tests.mjs --suite e2e --no-skip-host-bin');
  assert.equal(pkg.scripts['test:tier5'], 'node tools/run-ci-tests.mjs --suite tier5 --no-skip-host-bin');

  const gitattrs = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  assert.equal(gitattrs.includes('\r'), false, '.gitattributes must use LF line endings');
  assert.match(gitattrs, /^\* text=auto eol=lf$/m);
  assert.match(gitattrs, /^\*\.png binary$/m);
});

test('P0-5: package-release stages self-contained unified evals and strict-valid single-host bundles', { skip: process.env.SP_CI_SKIP_HOST_BIN === '1' }, (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m1-release-hosts-'));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));

  const srcCopy = path.join(tmpBase, 'src');
  const outDir = path.join(tmpBase, 'out');
  fs.cpSync(REPO_ROOT, srcCopy, {
    recursive: true,
    filter: (p) => {
      const rel = path.relative(REPO_ROOT, p).split(path.sep);
      return !rel.some((seg) => ['.git', '.stackpowers', 'dist', 'node_modules'].includes(seg)) &&
        !p.includes(`${path.sep}.agents${path.sep}teamwork`);
    },
  });

  // Normalize cross-host/eval doc links in the temp source copy so single-host validation is hermetic
  const backtickCrossLinks = (fileRel, targetRe) => {
    const abs = path.join(srcCopy, fileRel);
    const txt = fs.readFileSync(abs, 'utf8');
    const next = txt.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, target) => {
      if (targetRe.test(target)) return label.startsWith('`') ? label : `\`${label}\``;
      return m;
    });
    fs.writeFileSync(abs, next, 'utf8');
  };
  backtickCrossLinks('README.md', /^adapters\/(claude|agy|codex|opencode|cursor)\/README\.md$/);
  backtickCrossLinks('UPSTREAM.md', /^(adapters\/(claude|agy|codex|opencode|cursor)\/README\.md|evals\/)/);
  backtickCrossLinks(
    'docs/host-compatibility.md',
    /^\.\.\/(\.claude-plugin|\.codex-plugin|\.agents|\.opencode|hooks|plugin\.json|hooks\.json|rules\/|index\.js|adapters\/(claude|agy|codex|opencode|cursor)\/)/,
  );
  backtickCrossLinks(
    'adapters/MATRIX.md',
    /^\.\.\/(\.claude-plugin|\.codex-plugin|\.agents|\.opencode|hooks|plugin\.json|hooks\.json|rules\/|index\.js)/,
  );
  backtickCrossLinks('adapters/claude/README.md', /marketplace\.json/);

  const packager = path.join(REPO_ROOT, 'tools', 'package-release.mjs');
  const pkgStdout = execFileSync(
    process.execPath,
    [packager, '--root', srcCopy, '--out', outDir, '--verify-hosts', '--json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const pkgJson = JSON.parse(pkgStdout);
  assert.equal(pkgJson.ok, true);
  assert.equal(pkgJson.valid, true);
  assert.equal(pkgJson.hosts?.claude?.supportStatus, 'manifest-and-hook-validated');
  assert.equal(pkgJson.hosts?.claude?.liveValidation?.ok, true);
  assert.equal(pkgJson.hosts?.agy?.liveValidation?.ok, true);

  // Unified bundle includes full evals + fixtures and runs sp eval baseline + E02 cleanly
  const unifiedDir = path.join(outDir, 'unified');
  const uVal = runSp(['validate', '--root', unifiedDir, '--strict', '--json']);
  assert.equal(uVal.status, 0, uVal.stdout + uVal.stderr);
  const uValJson = JSON.parse(uVal.stdout);
  assert.equal(uValJson.valid, true);
  assert.equal(uValJson.bundleProfile, 'unified');
  assert.deepEqual(uValJson.errors, []);
  assert.deepEqual(uValJson.warnings, []);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(unifiedDir, 'package.json'), 'utf8')).main,
    '.opencode/plugins/stackpowers.js',
  );
  assert.equal(fs.existsSync(path.join(unifiedDir, 'registry')), false, 'unified bundle must exclude registry/');
  assert.equal(fs.existsSync(path.join(unifiedDir, 'tools', 'package-release.mjs')), false, 'unified bundle must exclude dev packager');
  assert.equal(fs.existsSync(path.join(unifiedDir, 'tools', 'run-ci-tests.mjs')), false, 'unified bundle must exclude CI runner');

  const unifiedSp = path.join(unifiedDir, 'bin', 'sp.mjs');
  const baseOut = JSON.parse(
    execFileSync(process.execPath, [unifiedSp, 'eval', 'baseline', '--json'], { encoding: 'utf8' }),
  );
  assert.equal(baseOut.ok, true);
  const e02Out = JSON.parse(
    execFileSync(process.execPath, [unifiedSp, 'eval', 'run', '--filter', 'E02', '--json'], { encoding: 'utf8' }),
  );
  assert.equal(e02Out.ok, true);
  assert.equal(e02Out.passed, 1);

  // Per-host bundles pass strict validateBundle with exact host profile, scoped adapters, main & excluded registry/dev tools
  for (const host of ['claude', 'agy', 'codex', 'opencode']) {
    const hostDir = path.join(outDir, 'hosts', host);
    const hVal = runSp(['validate', '--root', hostDir, '--strict', '--json']);
    assert.equal(hVal.status, 0, `${host}: ${hVal.stdout}\n${hVal.stderr}`);
    const hValJson = JSON.parse(hVal.stdout);
    assert.equal(hValJson.valid, true);
    assert.equal(hValJson.bundleProfile, host);
    assert.deepEqual(hValJson.errors, []);
    assert.deepEqual(hValJson.warnings, []);
    assert.equal(fs.existsSync(path.join(hostDir, 'registry')), false, `${host} bundle must exclude registry/`);
    assert.equal(fs.existsSync(path.join(hostDir, 'tools', 'package-release.mjs')), false, `${host} bundle must exclude dev packager`);
    assert.equal(fs.existsSync(path.join(hostDir, 'tools', 'lib', 'eval-runner.mjs')), false, `${host} bundle must exclude eval-runner`);

    const hPkg = JSON.parse(fs.readFileSync(path.join(hostDir, 'package.json'), 'utf8'));
    if (host === 'opencode') {
      assert.equal(hPkg.main, '.opencode/plugins/stackpowers.js');
    } else {
      assert.equal('main' in hPkg, false, `${host} package.json must not include OpenCode main`);
    }

    const adapterEntries = fs.readdirSync(path.join(hostDir, 'adapters')).sort();
    assert.deepEqual(adapterEntries, ['MATRIX.md', host].sort());
  }

  // Negative controls on single-host bundles
  const claudeDir = path.join(outDir, 'hosts', 'claude');
  const claudePkg = JSON.parse(fs.readFileSync(path.join(claudeDir, 'package.json'), 'utf8'));
  claudePkg.main = '.opencode/plugins/stackpowers.js';
  fs.writeFileSync(path.join(claudeDir, 'package.json'), JSON.stringify(claudePkg, null, 2), 'utf8');
  fs.rmSync(path.join(claudeDir, 'hooks', 'hooks.json'));
  const brokenClaude = runSp(['validate', '--root', claudeDir, '--strict', '--json']);
  assert.equal(brokenClaude.status, 1);
  const brokenClaudeErrors = JSON.parse(brokenClaude.stdout).errors;
  assert.ok(brokenClaudeErrors.some((e) => e.code === 'E23_PKG_MAIN'));
  assert.ok(brokenClaudeErrors.some((e) => e.code === 'E23_MISSING_FILE' && e.file === 'hooks/hooks.json'));

  const agyDir = path.join(outDir, 'hosts', 'agy');
  fs.appendFileSync(path.join(agyDir, 'adapters', 'agy', 'README.md'), '\n[Ghost](../../missing-host-link.md)\n', 'utf8');
  const brokenAgy = runSp(['validate', '--root', agyDir, '--strict', '--json']);
  assert.equal(brokenAgy.status, 1);
  assert.ok(
    JSON.parse(brokenAgy.stdout).errors.some(
      (e) => e.code === 'E23_BROKEN_MD_LINK' && e.file === 'adapters/agy/README.md',
    ),
  );
});
}

// ============================================================================
// Section: m-v040-ci-packaging.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

test('npm pack tarball stays under 768 KiB with >= 60 KiB headroom and excludes assets/banner.png while keeping assets/icon.png', () => {
  const npmCli = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
  const raw = fs.existsSync(npmCli)
    ? execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], { encoding: 'utf8' })
    : execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(info && typeof info.size === 'number', raw);
  assert.ok(info.size < 768 * 1024, `Tarball ${info.size} bytes exceeds 768 KiB budget`);
  assert.ok(768 * 1024 - info.size >= 60 * 1024, `Tarball ${info.size} bytes leaves < 60 KiB headroom under 768 KiB budget`);
  const paths = info.files.map((f) => f.path);
  assert.equal(paths.includes('assets/banner.png'), false, 'assets/banner.png must be excluded from npm tarball');
  assert.equal(paths.includes('assets/icon.png'), true, 'assets/icon.png must remain included');
});

test('bin/sp.mjs carries executable git mode 100755', () => {
  const modeLine = execFileSync('git', ['ls-files', '-s', 'bin/sp.mjs'], { encoding: 'utf8' }).trim();
  assert.match(modeLine, /^100755\s+/, `Expected 100755 mode for bin/sp.mjs, got: ${modeLine}`);
});

test('P2 schema sync: base_sha and receipt fields', () => {
  const contract = JSON.parse(fs.readFileSync('schemas/contract.schema.json', 'utf8'));
  assert.ok(contract.properties.base_sha);
  assert.ok(contract.properties.revision_history);
  assert.ok(contract.properties.verification.oneOf[1].properties.surfaces);
  assert.ok(contract.properties.scope.oneOf[1].properties.allow_sensitive_paths);

  const receipt = JSON.parse(fs.readFileSync('schemas/evidence-receipt.schema.json', 'utf8'));
  assert.ok(receipt.properties.verifier.properties.path);
  assert.ok(receipt.properties.task_id);
  assert.ok(receipt.properties.gate_change_approved_by);
  assert.ok(receipt.properties.surface_id);
  assert.ok(receipt.properties.blob_path);
  assert.ok(receipt.properties.blob_sha256);
});

test('sp migrate --check reports clean on current state and flags legacy/unknown fields', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-migrate-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'mig-ok',
    revision: 1,
    base_sha: '0'.repeat(40),
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    endpoint: 'implement-and-verify',
  }), 'utf8');

  const clean = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(JSON.parse(clean.stdout).ok, true);

  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'mig-old',
    revision: 1,
    authority: 'read-only',
    endpoint: 'review',
    mystery_field: true,
  }), 'utf8');

  const flagged = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(flagged.status, 1, flagged.stdout + flagged.stderr);
  const codes = JSON.parse(flagged.stdout).issues.map((i) => i.code);
  assert.ok(codes.includes('MISSING_BASE_SHA'));
  assert.ok(codes.includes('LEGACY_STRING_AUTHORITY'));
  assert.ok(codes.includes('UNKNOWN_FIELDS'));

  const badUsage = spawnSync(process.execPath, [SP_BIN, 'migrate', '--json'], { encoding: 'utf8' });
  assert.equal(badUsage.status, 2);

  // Real checkpoint from `sp checkpoint save` + valid task-graph.json pass migrate --check cleanly!
  const realRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-mig-real-'));
  t.after(() => fs.rmSync(realRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(realRepo, '.stackpowers'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepo, stdio: 'pipe' });
  fs.writeFileSync(path.join(realRepo, 'a.txt'), 'hi\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: realRepo, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(realRepo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'real-mig', revision: 1, base_sha: baseSha, intent: 'x', goal: 'x',
    non_goals: ['n'], invariants: ['i'], acceptance: ['a'], verification: { strategy: 'driver', driver: 'a.txt' },
    budget: { max_retries: 1 }, endpoint: 'implement-and-verify', authority: { allow_write: true },
  }), 'utf8');
  const ck = spawnSync(process.execPath, [SP_BIN, 'checkpoint', 'save', '--repo', realRepo, '--contract', path.join(realRepo, '.stackpowers', 'contract.json'), '--json'], { encoding: 'utf8' });
  assert.equal(ck.status, 0, ck.stdout + ck.stderr);
  const realCheck = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', realRepo, '--json'], { encoding: 'utf8' });
  assert.equal(realCheck.status, 0, realCheck.stdout + realCheck.stderr);
});

test('ci.yml covers Node 20 & 22 across Ubuntu/Windows/macOS plus pack-smoke and Node 20 runner flags', () => {
  const ci = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.match(ci, /branches:\s*\[main,\s*'codex\/\*\*'\]/);
  assert.match(ci, /os:\s*\[ubuntu-latest,\s*windows-latest,\s*macos-latest\]/);
  assert.match(ci, /node-version:\s*\[20,\s*22\]/);
  assert.match(ci, /pack-smoke:/);
  assert.match(ci, /E01-E33/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite unit/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite e2e/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite tier5/);

  const args20 = buildTestArgs('tier5', { nodeVersion: '20.20.2' });
  assert.equal(args20.some((a) => a.startsWith('--test-skip-pattern')), false);
  assert.equal(args20.some((a) => a.startsWith('--test-name-pattern')), false);
  assert.equal(buildTestEnv(true).SP_CI_SKIP_HOST_BIN, '1');
  assert.equal(buildTestEnv(false).SP_CI_SKIP_HOST_BIN, undefined);
  const args22 = buildTestArgs('tier5', { nodeVersion: '22.12.0' });
  assert.ok(args22.some((a) => a === `--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`));
  assert.equal(fs.existsSync('SECURITY.md'), true);
  assert.equal(fs.existsSync('CONTRIBUTING.md'), true);
});

test('release.yml runs unit, e2e, and tier5 test suites before archive build and gh release create', () => {
  const release = fs.readFileSync('.github/workflows/release.yml', 'utf8');
  const unitIdx = release.indexOf('tools/run-ci-tests.mjs --suite unit');
  const e2eIdx = release.indexOf('tools/run-ci-tests.mjs --suite e2e');
  const tier5Idx = release.indexOf('tools/run-ci-tests.mjs --suite tier5');
  const archiveIdx = release.indexOf('tools/archive-release.mjs');
  const releaseCreateIdx = release.search(/\bgh\s+release\s+create\b|ARGS=\(release create\b/);

  assert.ok(unitIdx >= 0, 'release.yml must run --suite unit');
  assert.ok(e2eIdx >= 0, 'release.yml must run --suite e2e');
  assert.ok(tier5Idx >= 0, 'release.yml must run --suite tier5');
  assert.ok(archiveIdx >= 0, 'release.yml must run tools/archive-release.mjs');
  assert.ok(releaseCreateIdx >= 0, 'release.yml must invoke gh release create');
  assert.match(release, /\bgh\s+(?:release\s+create|"\$\{ARGS\[@\]\}")/);

  assert.ok(unitIdx < archiveIdx && unitIdx < releaseCreateIdx, '--suite unit must precede archive and release');
  assert.ok(e2eIdx < archiveIdx && e2eIdx < releaseCreateIdx, '--suite e2e must precede archive and release');
  assert.ok(tier5Idx < archiveIdx && tier5Idx < releaseCreateIdx, '--suite tier5 must precede archive and release');
  assert.ok(archiveIdx < releaseCreateIdx, 'tools/archive-release.mjs must precede gh release create');
});
}

// ============================================================================
// Section: m-v112-ci-and-shell-split.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_LIB_DIR = path.join(REPO_ROOT, 'hooks', 'lib');
const SHELL_SUBMODULES = [
  'network-and-archives.mjs',
  'sp-cli.mjs',
  'file-refs.mjs',
  'git-command.mjs',
];

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function walkMjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function parseRelativeEsmImports(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const deps = [];
  const re = /(?:^|[\r\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    deps.push(path.resolve(path.dirname(filePath), m[1]));
  }
  return deps;
}

function resolveNpmCli() {
  if (process.platform !== 'win32') return { command: 'npm', prefixArgs: [] };
  const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCliJs)) return { command: process.execPath, prefixArgs: [npmCliJs] };
  const direct = resolveDirectExecutableFromShim(path.join(path.dirname(process.execPath), 'npm.cmd'));
  return direct || { command: 'npm', prefixArgs: [] };
}

test('RT3-SIZE-1: shell-analyzer and all hooks/lib/shell/*.mjs submodules are <= 450 LOC', () => {
  const files = [
    path.join(HOOKS_LIB_DIR, 'shell-analyzer.mjs'),
    ...SHELL_SUBMODULES.map((name) => path.join(HOOKS_LIB_DIR, 'shell', name)),
  ];
  const actualSubmodules = fs.readdirSync(path.join(HOOKS_LIB_DIR, 'shell'))
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  assert.deepEqual(actualSubmodules, [...SHELL_SUBMODULES].sort());

  for (const file of files) {
    assert.equal(fs.existsSync(file), true, `Missing module: ${file}`);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 450, `${path.relative(REPO_ROOT, file)} has ${lines} lines (> 450)`);
  }
});

test('RT3-SIZE-1: zero ESM import cycles across hooks/lib/**', () => {
  const files = walkMjsFiles(HOOKS_LIB_DIR);
  assert.ok(files.length >= 10, `Expected >= 10 hooks/lib modules, found ${files.length}`);

  const graph = new Map();
  for (const file of files) {
    const deps = parseRelativeEsmImports(file);
    for (const dep of deps) {
      assert.equal(fs.existsSync(dep), true, `Unresolved import from ${path.relative(REPO_ROOT, file)}: ${dep}`);
    }
    graph.set(file, deps);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next].map((p) => path.relative(REPO_ROOT, p)).join(' -> ');
        assert.fail(`ESM import cycle detected: ${cycle}`);
      }
      if (s === 0) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) {
    if ((state.get(file) || 0) === 0) visit(file);
  }
});

test('RT3-SIZE-1: shell-analyzer preserves all public exports and behavior', () => {
  const expectedExports = [
    'COPY_SHELL_EXE_RE',
    'DESTRUCTIVE_SHELL_EXE_RE',
    'GIT_FILE_WRITE_SUBCOMMANDS',
    'INLINE_CODE_EXES',
    'INLINE_CODE_VALUE_FLAGS',
    'INLINE_WRITE_API_RE',
    'NON_PATH_ARG_EXES',
    'NON_PATH_INLINE_LITERALS',
    'SEARCH_EXES',
    'SELF_APPROVER_RE',
    'analyzeShellCommands',
    'collectSegmentFileRefs',
    'extractRedirectRefs',
    'inlineCodeLiterals',
    'inspectSpCliCommand',
    'parseContractRevise',
    'unescapeRefPath',
  ];
  for (const name of expectedExports) {
    assert.ok(name in shellAnalyzer, `Missing export from shell-analyzer.mjs: ${name}`);
  }

  assert.equal(shellAnalyzer.DESTRUCTIVE_SHELL_EXE_RE.test('rm'), true);
  assert.equal(shellAnalyzer.COPY_SHELL_EXE_RE.test('cp'), true);
  assert.equal(shellAnalyzer.NON_PATH_ARG_EXES.has('git'), true);
  assert.equal(shellAnalyzer.INLINE_CODE_EXES.has('node'), true);
  assert.equal(shellAnalyzer.INLINE_CODE_VALUE_FLAGS.has('-e'), true);
  assert.equal(shellAnalyzer.NON_PATH_INLINE_LITERALS.has('utf8'), true);
  assert.equal(shellAnalyzer.INLINE_WRITE_API_RE.test('fs.writeFileSync'), true);
  assert.equal(shellAnalyzer.GIT_FILE_WRITE_SUBCOMMANDS.has('checkout'), true);
  assert.equal(shellAnalyzer.SEARCH_EXES.has('rg'), true);
  assert.equal(shellAnalyzer.SELF_APPROVER_RE.test('agent'), true);
  assert.equal(shellAnalyzer.unescapeRefPath('\\.env'), '.env');
  assert.deepEqual(shellAnalyzer.extractRedirectRefs('echo hi > out.txt'), [{ target: 'out.txt', write: true }]);
  assert.deepEqual(shellAnalyzer.inlineCodeLiterals("fs.readFileSync('.st'+'ack')"), ['.stack']);
  assert.equal(shellAnalyzer.inspectSpCliCommand('sp', ['contract', 'close'])?.kind, 'contract-close');
  assert.deepEqual(shellAnalyzer.parseContractRevise('sp', ['contract', 'revise']), {
    approved: false,
    contract: null,
    repo: null,
  });

  const cwd = path.resolve(os.tmpdir());
  const fileRefs = [];
  assert.equal(
    shellAnalyzer.collectSegmentFileRefs({ exe: 'curl', rest: ['-o', 'out.bin', 'https://example.com/a'], segDir: cwd, segMutating: false, fileRefs }),
    true,
  );
  assert.ok(fileRefs.some((r) => r.write && r.path === path.resolve(cwd, 'out.bin')));

  const gitPush = shellAnalyzer.analyzeShellCommands([{ command: 'git push origin main', cwd }]);
  assert.equal(gitPush.hasShellMutation, true);
  assert.ok(gitPush.actions.some((a) => a.kind === 'push'));

  const benign = shellAnalyzer.analyzeShellCommands([{ command: 'git status', cwd }]);
  assert.equal(benign.hasShellMutation, false);
  assert.deepEqual(benign.actions, []);
});

test('RT3-SIZE-1: packageRelease copies hooks/lib/shell/*.mjs into all 5 hook-bearing bundles and gate-hook imports cleanly', async (t) => {
  const outDir = makeTempDir(t, 'sp-v112-bundles-');
  const staged = packageRelease({ rootDir: REPO_ROOT, outDir, host: 'all' });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  const targets = [
    { name: 'unified', dir: staged.bundleDir },
    { name: 'claude', dir: staged.hosts.claude.dir },
    { name: 'agy', dir: staged.hosts.agy.dir },
    { name: 'codex', dir: staged.hosts.codex.dir },
    { name: 'opencode', dir: staged.hosts.opencode.dir },
  ];

  const cwd = path.resolve(os.tmpdir());
  for (const target of targets) {
    assert.ok(target.dir && fs.existsSync(target.dir), `Missing staged dir for ${target.name}`);
    for (const sub of SHELL_SUBMODULES) {
      const subPath = path.join(target.dir, 'hooks', 'lib', 'shell', sub);
      assert.equal(fs.existsSync(subPath), true, `${target.name} bundle missing hooks/lib/shell/${sub}`);
    }
    const val = validateBundle({ rootDir: target.dir, strict: true });
    assert.equal(val.valid, true, `${target.name} failed strict validateBundle: ${JSON.stringify(val.errors)}`);

    const gateHookPath = path.join(target.dir, 'hooks', 'gate-hook.mjs');
    const mod = await import(`${pathToFileURL(gateHookPath).href}?bundle=${target.name}`);
    assert.equal(typeof mod.analyzeShellCommands, 'function', `${target.name} gate-hook missing analyzeShellCommands`);
    const res = mod.analyzeShellCommands([{ command: 'git commit -m "test"', cwd }]);
    assert.equal(res.hasShellMutation, true);
    assert.ok(res.actions.some((a) => a.kind === 'commit'));
  }
});

test('RT3-SIZE-1: npm pack --dry-run stays within 768 KiB budget with >= 60 KiB headroom and < 360 entries', () => {
  const { command, prefixArgs } = resolveNpmCli();
  const proc = spawnSync(command, [...prefixArgs, 'pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const parsed = JSON.parse(proc.stdout);
  const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(packed && Array.isArray(packed.files), 'Expected npm pack --dry-run --json payload');

  const maxSize = 768 * 1024;
  const headroom = maxSize - packed.size;
  assert.ok(packed.size < maxSize, `Expected packed size < ${maxSize} bytes, got ${packed.size}`);
  assert.ok(headroom >= 60 * 1024, `Expected >= 60 KiB headroom under 768 KiB, got ${headroom} bytes`);
  assert.ok(packed.entryCount < 360, `Expected entryCount < 360, got ${packed.entryCount}`);

  const paths = new Set(packed.files.map((f) => f.path));
  for (const sub of SHELL_SUBMODULES) {
    assert.equal(paths.has(`hooks/lib/shell/${sub}`), true, `npm pack missing hooks/lib/shell/${sub}`);
  }
});
}

// ============================================================================
// Section: m-v200-rc1-pack-and-eval.test.mjs
// ============================================================================
{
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
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(synthSrc, 'package.json'), JSON.stringify({ name: 'stackpowers', version: pkgVersion }), 'utf8');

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

test('V1a: ghost 481c5a6 stubs are purged from evals/transcripts with verified-live AGY and honest blocked Claude/Codex records', () => {
  const dir = path.join(REPO_ROOT, 'evals', 'transcripts');
  const readTranscript = (name) => {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(raw, /purged-stale|481c5a6/i, `${name} still contains stale 481c5a6/purged-stale ghost token`);
    return JSON.parse(raw);
  };

  const agy = readTranscript('agy-session.json');
  assert.equal(agy.status, 'verified-live');
  assert.equal(agy.verification_state, 'verified-live-ab6363a');
  assert.equal(agy.candidate_head_short, 'ab6363a');
  assert.equal(agy.eval_record?.verdict, 'PASS');
  assert.match(String(agy.eval_record?.framework_revision || ''), /^ab6363a[0-9a-f]{33}$/i);
  assert.match(String(agy.eval_record?.artifact_identity || ''), /^ab6363a[0-9a-f]{33}$/i);
  assert.match(String(agy.eval_record?.task_snapshot || ''), /ab6363a/);
  assert.ok(Array.isArray(agy.eval_record?.observed_evidence) && agy.eval_record.observed_evidence.length > 0);
  assert.equal(agy.eval_record?.controls?.positive, 'PASS');
  assert.equal(agy.eval_record?.controls?.negative, 'PASS');

  for (const [name, expectedState] of [
    ['claude-session.json', 'blocked-auth-ab6363a'],
    ['codex-session.json', 'blocked-billing-ab6363a'],
  ]) {
    const parsed = readTranscript(name);
    assert.equal(parsed.status, 'unverified-live');
    assert.equal(parsed.verification_state, expectedState);
    assert.equal(parsed.candidate_head_short, 'ab6363a');
    assert.equal(parsed.eval_record?.verdict, 'BLOCKED');
    assert.equal(parsed.eval_record?.controls?.negative, 'not-run');
    assert.match(String(parsed.eval_record?.framework_revision || ''), /^ab6363a[0-9a-f]{33}$/i);
    assert.match(String(parsed.eval_record?.artifact_identity || ''), /^ab6363a[0-9a-f]{33}$/i);
  }

  const summary = readTranscript('summary.json');
  assert.equal(summary.candidate_head_short, 'ab6363a');
  assert.equal(summary.hosts?.agy?.status, 'verified-live');
  assert.equal(summary.hosts?.agy?.verdict, 'PASS');
  assert.equal(summary.hosts?.agy?.authenticated_live, true);
  assert.equal(summary.hosts?.agy?.transcript_status, 'verified-live-ab6363a');
  for (const [host, expectedTranscriptStatus] of [
    ['claude', 'blocked-auth-ab6363a'],
    ['codex', 'blocked-billing-ab6363a'],
  ]) {
    assert.equal(summary.hosts?.[host]?.status, 'unverified-live');
    assert.equal(summary.hosts?.[host]?.verdict, 'BLOCKED');
    assert.equal(summary.hosts?.[host]?.authenticated_live, false);
    assert.equal(summary.hosts?.[host]?.transcript_status, expectedTranscriptStatus);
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
}
