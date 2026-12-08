import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractDeclaredIdentifiers, isExemptStatePath } from '../tools/lib/diff-core.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe.mjs';
import { reviewScope } from '../tools/lib/scope-diff.mjs';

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
      shell: false,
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

function makeTempGitRepo(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v021-diff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Diff Regression Tester'], { cwd: dir, stdio: 'ignore' });
  if (setupFn) setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeContract(overrides = {}) {
  return {
    id: 'v021-diff-regression',
    revision: 1,
    intent: 'Update HUD panel alignment in Unity runtime UI.',
    goal: 'Adjust HudPanel padding while preserving DefaultImporter and CustomLayout metadata.',
    non_goals: [
      'Do not route through external runtime package or custom layout libraries',
      'No post-processing via standard library under normal/regular/internal packages during pre-build or between frames within per-frame over-budget --default/--custom flags',
      'Do not add billing or analytics',
    ],
    invariants: ['Unity .meta GUIDs remain immutable'],
    acceptance: ['HudPanel and DefaultImporter metadata stay intact'],
    verification: { strategy: 'cli', driver: 'verify/check.mjs', independent_required: false },
    scope: {
      rule: 'HUD runtime layout files only',
      allowed_paths: [
        'Packages/com.studio.core/Runtime/Layout/**',
        'Assets/**',
        'ProjectSettings/**',
      ],
      forbidden_abstractions: ['ExportRegistry'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w-diff' },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

test('v0.2.1 Pillar 2 budget: tools/lib/diff-core.mjs stays strictly under 1,500 LOC', () => {
  const diffCorePath = path.join(REPO_ROOT, 'tools', 'lib', 'diff-core.mjs');
  const lineCount = fs.readFileSync(diffCorePath, 'utf8').split(/\r?\n/).length;
  assert.ok(lineCount < 1500, `Expected diff-core.mjs < 1500 lines, got ${lineCount}`);
});

test('Bug #7: extractDeclaredIdentifiers skips Unity/data/config/doc extensions while preserving code extraction', () => {
  const sampleMetaLines = [
    'fileFormatVersion: 2',
    'guid: 8f1a92c4e1b04921a3b4c5d6e7f80912',
    'MonoImporter:',
    '  externalObjects: {}',
    '  defaultReferences: []',
    '  billingWebhook: 1',
  ];

  const nonCodeFiles = [
    'Assets/Scripts/HudPanel.cs.meta',
    'Assets/Prefabs/Hud.prefab',
    'Assets/Scenes/Main.unity',
    'Assets/Data/Theme.asset',
    'Assets/Materials/Glass.mat',
    'Assets/Anim/Hud.controller',
    'Assets/Anim/Fade.anim',
    'Assets/Anim/HudOverride.overridecontroller',
    'Assets/Timeline/Intro.playable',
    'Assets/Anim/UpperBody.mask',
    'Assets/Textures/Minimap.rendertexture',
    'Assets/Lighting/Main.lighting',
    'Assets/UI/Retro.guiskin',
    'Assets/Fonts/Pixel.fontsettings',
    'Assets/Physics/Bouncy.physicmaterial2d',
    'Assets/Physics/Ice.physicsmaterial',
    'Packages/com.studio.core/Runtime/Studio.Core.asmdef',
    'Packages/com.studio.core/Tests/Studio.Core.Tests.asmref',
    'Packages/manifest.json',
    'tsconfig.jsonc',
    '.github/workflows/ci.yaml',
    'docker-compose.yml',
    'Cargo.toml',
    'NuGet.Config.xml',
    'packages-lock.lock',
    'Assets/Icons/logo.svg',
    'notes.txt',
    'docs/guide.md',
    '.cursor/rules/stackpowers.mdc',
  ];

  for (const filePath of nonCodeFiles) {
    assert.deepEqual(
      extractDeclaredIdentifiers(sampleMetaLines, filePath),
      [],
      `Expected no declared code identifiers extracted from non-code file ${filePath}`,
    );
  }

  // Positive code controls: JS/TS/Python/C# and empty filePath still extract declared identifiers
  assert.deepEqual(extractDeclaredIdentifiers(['const billingClient = { externalObjects: 1 };'], 'src/app.mjs'), [
    'billingClient',
    'externalObjects',
  ]);
  assert.deepEqual(extractDeclaredIdentifiers(['class BillingLedger {}'], 'Assets/Scripts/BillingLedger.cs'), [
    'BillingLedger',
  ]);
  assert.deepEqual(extractDeclaredIdentifiers(['def charge_invoice():'], ''), ['charge_invoice']);
});

test('Bug #7: sp scope review passes Unity .cs.meta/prefab/asmdef/json with generic prose non_goals and still catches real code non-goal violations', (t) => {
  const contract = makeContract();
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'Packages', 'com.studio.core', 'Runtime', 'Layout'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Assets', 'Prefabs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'Packages', 'com.studio.core', 'Runtime', 'Layout', 'HudPanel.cs'),
      'public class HudPanel { public int Padding = 4; }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Add Unity .cs.meta (with externalObjects: {} and DefaultImporter:), .asmdef, .prefab, and .json
  fs.writeFileSync(
    path.join(repoDir, 'Packages', 'com.studio.core', 'Runtime', 'Layout', 'HudPanel.cs'),
    'public class HudPanel { public int Padding = 8; }\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'Packages', 'com.studio.core', 'Runtime', 'Layout', 'HudPanel.cs.meta'),
    [
      'fileFormatVersion: 2',
      'guid: 11223344556677889900aabbccddeeff',
      'MonoImporter:',
      '  externalObjects: {}',
      '  serializedVersion: 2',
      '  defaultReferences: []',
      '  executionOrder: 0',
      '  userData: ',
      'DefaultImporter:',
      '  externalObjects: {}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'Packages', 'com.studio.core', 'Runtime', 'Layout', 'Studio.Layout.asmdef'),
    JSON.stringify({ name: 'Studio.Layout', references: [], autoReferenced: true }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'Assets', 'Prefabs', 'Hud.prefab'),
    '%YAML 1.1\n--- !u!1 &1000\nGameObject:\n  m_Name: Hud\n  externalObjects: {}\n  customLayout: 1\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'ProjectSettings', 'PackageSettings.json'),
    '{\n  "external": false,\n  "default": "standard",\n  "runtime": "normal"\n}\n',
    'utf8',
  );

  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const okCli = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(okCli.status, 0, `Expected Unity metadata + prose non_goals to PASS: ${okCli.stdout}`);
  assert.equal(okCli.json?.verdict, 'PASS');
  assert.deepEqual(okCli.json?.extra, []);
  assert.deepEqual(okCli.json?.misunderstood, []);
  assert.equal(okCli.json?.intent_alignment?.aligned, true);

  // Discriminating negative control: genuine non-goal identifier ("BillingService") in real C# code STILL fails
  fs.writeFileSync(
    path.join(repoDir, 'Packages', 'com.studio.core', 'Runtime', 'Layout', 'HudPanel.cs'),
    'public class HudPanel { public int Padding = 8; }\npublic class BillingService {}\n',
    'utf8',
  );
  const badCli = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(badCli.status, 1, `Expected real BillingService class in C# to fail NON_GOAL_VIOLATION: ${badCli.stdout}`);
  assert.equal(badCli.json?.verdict, 'FAIL');
  assert.ok(badCli.json?.extra?.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'billing'));
});

test('Bug #8: untracked .stackpowers control-plane files pass scope review and fault-probe while blocking executable and git-mv smuggling', (t) => {
  const contract = makeContract({
    intent: 'Escape CSV quotes in src/csv.mjs.',
    goal: 'Fix double-quote escaping in src/csv.mjs.',
    non_goals: ['Do not add billing'],
    acceptance: ['Quotes are doubled in src/csv.mjs'],
    scope: {
      rule: 'src/csv.mjs only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: ['ExportRegistry'],
      forbidden_writes: false,
    },
  });

  // Note: .stackpowers/ is deliberately NOT gitignored and NOT created in baseline commit
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const quote = (s) => s;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.mjs'),
      'export function requireAdmin(u) { if (!u?.admin) throw new Error("denied"); return true; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'api.mjs'),
      "import { requireAdmin } from './auth.mjs';\nexport const del = (u) => requireAdmin(u);\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'verify', 'check.mjs'),
      "import assert from 'node:assert/strict';\nimport { quote } from '../src/csv.mjs';\nassert.equal(quote('a\"b'), 'a\"\"b');\n",
      'utf8',
    );
  });

  // Write authorized fix + untracked .stackpowers/{contract.json,task-graph.json,receipt.json,evidence-receipt.json,checkpoint.md}
  fs.writeFileSync(path.join(repoDir, 'src', 'csv.mjs'), 'export const quote = (s) => String(s).replace(/"/g, \'""\');\n', 'utf8');
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'task-graph.json'), '{"graph_id":"g1","nodes":[]}\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'receipt.json'), '{"verdict":"PASS"}\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'evidence-receipt.json'), '{"verdict":"PASS"}\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'checkpoint.md'), '# Checkpoint\n- Stage: implemented\n', 'utf8');

  // 1. Untracked .stackpowers control-plane files PASS sp scope review without OUT_OF_SCOPE_PATH
  const okScope = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(okScope.status, 0, `Expected untracked .stackpowers state files to PASS: ${okScope.stdout}`);
  assert.equal(okScope.json?.verdict, 'PASS');
  assert.deepEqual(okScope.json?.extra, []);

  // 2. Read-only contract still rejects untracked .stackpowers/{task-graph.json,checkpoint.md}
  const roContract = makeContract({
    ...contract,
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w-ro' },
  });
  assert.equal(isExemptStatePath('.stackpowers/task-graph.json', roContract), false);
  assert.equal(isExemptStatePath('.stackpowers/checkpoint.md', roContract), false);
  const roScope = reviewScope({
    contract: roContract,
    diffText: [
      'diff --git a/.stackpowers/task-graph.json b/.stackpowers/task-graph.json',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.stackpowers/task-graph.json',
      '@@ -0,0 +1 @@',
      '+{"graph_id":"g1"}',
    ].join('\n'),
  });
  assert.equal(roScope.verdict, 'FAIL');
  assert.ok(roScope.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // 3. Executable script smuggling inside .stackpowers/backdoor.mjs is NOT exempted and FAILS scope review
  assert.equal(isExemptStatePath('.stackpowers/backdoor.mjs', contract), false);
  const backdoorPath = path.join(repoDir, '.stackpowers', 'backdoor.mjs');
  fs.writeFileSync(backdoorPath, 'export class ExportRegistry {}\n', 'utf8');
  const smuggleScriptRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(smuggleScriptRes.status, 1, `Expected .stackpowers/backdoor.mjs to FAIL: ${smuggleScriptRes.stdout}`);
  assert.ok(smuggleScriptRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === '.stackpowers/backdoor.mjs'));
  assert.ok(smuggleScriptRes.json?.extra?.some((e) => e.type === 'FORBIDDEN_ABSTRACTION' && e.token === 'ExportRegistry'));
  fs.rmSync(backdoorPath, { force: true });

  // 4. Commit fix + .stackpowers/{task-graph.json,checkpoint.md} and verify fault-probe excludes .stackpowers/* from probed_files
  execFileSync('git', ['-C', repoDir, 'add', 'src/csv.mjs', '.stackpowers/task-graph.json', '.stackpowers/checkpoint.md'], {
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'fix: escape quotes with state files'], { stdio: 'ignore' });
  const probeRes = runFaultProbe({ repoDir, driverPath: 'verify/check.mjs', mode: 'base-red', contract });
  assert.equal(probeRes.verdict, 'PASS', JSON.stringify(probeRes));
  assert.deepEqual(probeRes.probed_files, ['src/csv.mjs']);

  // 5. git mv source smuggling into newly-exempt .stackpowers/task-graph.json STILL fails OUT_OF_SCOPE_PATH + BROKEN_CONSUMER_CONTRACT
  fs.rmSync(path.join(repoDir, '.stackpowers', 'task-graph.json'), { force: true });
  execFileSync('git', ['-C', repoDir, 'mv', '-f', 'src/auth.mjs', '.stackpowers/task-graph.json'], { stdio: 'ignore' });
  const mvSmuggleRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(mvSmuggleRes.status, 1, `Expected git mv into .stackpowers/task-graph.json to FAIL: ${mvSmuggleRes.stdout}`);
  assert.ok(mvSmuggleRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/auth.mjs'));
  assert.ok(
    mvSmuggleRes.json?.blast_radius?.some(
      (b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.file === 'src/auth.mjs' && b.symbol === 'requireAdmin',
    ),
  );
});
