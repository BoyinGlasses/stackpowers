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

test('sp validate rejects extra YAML frontmatter keys, unsafe bash hooks, root AGENTS.md, and non-empty Codex hooks', () => {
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
    delete codex.hooks;
    fs.writeFileSync(codexManifest, JSON.stringify(codex, null, 2));

    const res = runSp(['validate', '--root', tmpDir, '--json']);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    const codes = new Set(parsed.errors.map((e) => e.code));
    assert.ok(codes.has('SKILL_FORBIDDEN_FRONTMATTER_KEYS'));
    assert.ok(codes.has('HOOK_UNSAFE_SHELL'));
    assert.ok(codes.has('FORBIDDEN_ROOT_RULE_FILE'));
    assert.ok(codes.has('CODEX_HOOKS_NOT_EMPTY_OBJECT'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2-M5 CLI dispatch enforces subcommands, unknown-subcommand errors, eval help/list, and unknown-command exit 2', () => {
  for (const cmd of ['scope', 'verify', 'checkpoint', 'context', 'budget', 'task', 'graph', 'integration', 'eval']) {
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

test('live host validators (claude & agy) succeed when binaries exist', () => {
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
  assert.equal(pkg.scripts.test, 'node --test tests/m*.test.mjs tests/e2e/*.test.mjs tests/tier5-adversarial.test.mjs');
  assert.equal(pkg.scripts['test:unit'], 'node --test tests/m*.test.mjs');
  assert.equal(pkg.scripts['test:e2e'], 'node --test tests/e2e/*.test.mjs');
  assert.equal(pkg.scripts['test:tier5'], 'node --test tests/tier5-adversarial.test.mjs');

  const gitattrs = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  assert.equal(gitattrs.includes('\r'), false, '.gitattributes must use LF line endings');
  assert.match(gitattrs, /^\* text=auto eol=lf$/m);
  assert.match(gitattrs, /^\*\.png binary$/m);
});
