import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
