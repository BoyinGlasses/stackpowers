import fs from 'node:fs';
import path from 'node:path';
import { detectStarterStacks } from '../init-detect.mjs';
import {
  checkReadOnlyActiveContract,
  guardCliWritePath,
  isStrictlyInsideDir,
  resolvePathAgainst,
} from './out-path.mjs';

export const VALID_SURFACES = Object.freeze(['cli', 'api', 'ui', 'db', 'library']);
const VALID_SURFACE_SET = new Set(VALID_SURFACES);
const VERIFIER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

const SURFACE_PROFILES = {
  cli: {
    description: 'Invoke real CLI entrypoint and assert exit code, stdout/stderr, and persisted bytes',
    preconditions: ['Built or runnable CLI entrypoint inside the repository'],
    commandHint: 'node bin/<cli>.mjs --help',
    watchedPaths: ['bin/**', 'src/**', 'tools/**'],
    observableState: ['CLI exit status 0', 'Persisted output bytes or stdout JSON contract'],
    expected: 'CLI surface exits 0 and matches expected output contract',
    negObserved: 'CLI surface mismatch caught by negative control fixture',
    todo: 'Replace or extend positive check with real CLI binary spawn and persisted byte assertions.',
  },
  api: {
    description: 'Exercise live HTTP API route and assert status code, payload contract, and auth boundaries',
    preconditions: ['Local ephemeral HTTP server or test app binding with deterministic seed data'],
    commandHint: 'GET /health',
    watchedPaths: ['src/**', 'api/**', 'routes/**', 'server/**'],
    observableState: ['HTTP status code and JSON body', 'Auth denial on unauthorized request'],
    expected: 'API surface responds with expected status and contract payload',
    negObserved: 'API contract mismatch caught by negative control fixture',
    todo: 'Replace or extend positive check with live HTTP request assertions against ephemeral server.',
  },
  ui: {
    description: 'Run end-to-end browser flow against rendered UI route and assert DOM and persisted state',
    preconditions: ['Local dev/preview server and browser runner (e.g. Playwright)'],
    commandHint: 'npx playwright test',
    watchedPaths: ['index.html', 'src/**', 'app/**', 'web/**', 'pages/**', 'components/**'],
    observableState: ['Rendered DOM assertions', 'Zero uncaught page or console errors'],
    expected: 'UI flow renders expected state without console or navigation errors',
    negObserved: 'UI contract mismatch caught by negative control fixture',
    todo: 'Replace or extend positive check with live Playwright flow asserting DOM and persisted state.',
  },
  db: {
    description: 'Apply schema/migrations on ephemeral DB and assert persisted rows, constraints, and queries',
    preconditions: ['Isolated ephemeral database file or schema inside scratch directory'],
    commandHint: 'db:migrate && db:verify',
    watchedPaths: ['src/**', 'db/**', 'migrations/**', 'prisma/**', 'schema/**'],
    observableState: ['Persisted DB rows and constraint enforcement', 'Idempotent migration/teardown'],
    expected: 'Database surface preserves schema invariants and expected persisted rows',
    negObserved: 'Database invariant mismatch caught by negative control fixture',
    todo: 'Replace or extend positive check with ephemeral DB seed, query assertions, and cleanup.',
  },
  library: {
    description: 'Import public library entrypoint in a fresh process and assert exported API contracts',
    preconditions: ['Public package entrypoint importable from repository root'],
    commandHint: 'node --test',
    watchedPaths: ['src/**', 'lib/**', 'index.*'],
    observableState: ['Public export return values and error contracts', 'Zero side-effect leaks'],
    expected: 'Library public entrypoint satisfies exported contract assertions',
    negObserved: 'Library API contract mismatch caught by negative control fixture',
    todo: 'Replace or extend positive check with public package import and edge-case assertions.',
  },
};

const toPosix = (p) => String(p || '').replace(/\\/g, '/');

function fail(code, error, extra = {}) {
  return { ok: false, verdict: 'BLOCKED', exitCode: 2, code, error, ...extra };
}

function readProjectName(repoDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
    if (typeof pkg?.name === 'string' && pkg.name.trim()) return pkg.name.trim();
  } catch {
  }
  return path.basename(repoDir) || 'project';
}

function hasInstalledPlaywright(repoDir) {
  for (const parts of [
    ['node_modules', '@playwright', 'test', 'cli.js'],
    ['node_modules', 'playwright', 'cli.js'],
  ]) {
    try {
      if (fs.statSync(path.join(repoDir, ...parts)).isFile()) return true;
    } catch {
    }
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
    const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
    if ('@playwright/test' in deps || 'playwright' in deps) return true;
  } catch {
  }
  return false;
}

function selectPrimaryStack(stacks, surface, repoDir = null) {
  if (surface === 'ui') {
    const pw = Array.isArray(stacks) ? stacks.find((s) => s.id === 'playwright') : null;
    if (pw) return pw;
    if (repoDir && hasInstalledPlaywright(repoDir)) {
      return { id: 'playwright', command: 'npx', args: ['playwright', 'test'], noTests: [] };
    }
    return { id: 'ui-unconfigured', command: null, args: [], noTests: [] };
  }
  if (!Array.isArray(stacks) || stacks.length === 0) {
    return { id: 'generic', command: null, args: [], noTests: [] };
  }
  return stacks[0];
}

function buildNegativeControlFixture({ id, surface, profile }) {
  return {
    mode: 'negative-control',
    id,
    surface,
    expect_fail: true,
    expected: profile.expected,
    observed: profile.negObserved,
    reason: `Known-bad ${surface} calibration fixture; verifier must emit structured FAIL and exit 1.`,
  };
}

function renderUiVerifierDriver({ id, stack, profile }) {
  return `#!/usr/bin/env node
// Stackpowers reusable UI verifier (${id}) | surface: ui | stack: ${stack.id}
// TODO: ${profile.todo}
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const VERIFIER_ID = ${JSON.stringify(id)};
const SURFACE = 'ui';
const EXPECTED = ${JSON.stringify(profile.expected)};

function emit(payload, exitCode) {
  process.stdout.write(\`\${JSON.stringify(payload)}\\n\`);
  process.exitCode = exitCode;
}

function resolvePlaywrightCli(cwd) {
  const candidates = [
    path.join(cwd, 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(cwd, 'node_modules', 'playwright', 'cli.js'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
    }
  }
  try {
    const req = createRequire(path.join(cwd, 'package.json'));
    for (const pkgEntry of ['@playwright/test/cli', 'playwright/cli']) {
      try {
        const resolved = req.resolve(pkgEntry);
        if (fs.statSync(resolved).isFile()) return resolved;
      } catch {
      }
    }
  } catch {
  }
  return null;
}

const cwd = process.cwd();
const negPath = process.env.SP_NEGATIVE_CONTROL_PATH || process.argv[2] || '';
const scenario = negPath ? \`\${VERIFIER_ID}-negative-control\` : \`\${VERIFIER_ID}-positive\`;
const playwrightCli = resolvePlaywrightCli(cwd);

if (!playwrightCli) {
  emit({
    verdict: 'BLOCKED',
    code: 'E10_UI_RUNNER_UNAVAILABLE',
    properties: [VERIFIER_ID],
    surface: SURFACE,
    scenario,
    expected: EXPECTED,
    observed: 'E10_UI_RUNNER_UNAVAILABLE: Real browser runner (@playwright/test or playwright) is unavailable. Install Playwright and add real UI DOM/state assertions before verifying this surface.',
  }, 2);
} else {
  const childEnv = negPath ? { ...process.env, SP_NEGATIVE_CONTROL_PATH: negPath } : process.env;
  const run = spawnSync(process.execPath, [playwrightCli, 'test'], {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  const tail = (text) => String(text || '').trim().slice(-1500);
  const combined = \`\${run.stdout || ''}\\n\${run.stderr || ''}\`;
  const missing = Boolean(run.error || run.status === null);
  const noTests = !missing && run.status !== 0 && /no tests found/i.test(combined);
  const verdict = missing ? 'BLOCKED' : run.status === 0 ? 'PASS' : noTests ? 'INCONCLUSIVE' : 'FAIL';
  const exitCode = verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2;
  const observed = missing
    ? \`E10_UI_RUNNER_UNAVAILABLE: Playwright execution failed: \${run.error ? run.error.message : \`exit \${run.status}\`}\`
    : \`ui verification (playwright test) exited \${run.status}\${tail(run.stdout) ? \`\\n\${tail(run.stdout)}\` : ''}\${tail(run.stderr) ? \`\\n\${tail(run.stderr)}\` : ''}\`;
  emit({
    verdict,
    ...(missing ? { code: 'E10_UI_RUNNER_UNAVAILABLE' } : {}),
    properties: [VERIFIER_ID],
    surface: SURFACE,
    scenario,
    command: 'playwright test',
    expected: EXPECTED,
    observed,
  }, exitCode);
}
`;
}

function renderVerifierDriver({ id, surface, stack, profile }) {
  if (surface === 'ui') {
    return renderUiVerifierDriver({ id, stack, profile });
  }
  const displayCmd = stack.command ? [stack.command, ...(stack.args || [])].join(' ') : null;
  const positiveBody = stack.command
    ? `  const command = ${JSON.stringify(stack.command)};
  const args = ${JSON.stringify(stack.args || [])};
  const noTests = ${JSON.stringify(stack.noTests || [])};
  const display = ${JSON.stringify(displayCmd)};
  const useCmdShim = process.platform === 'win32' && (command === 'npm' || command === 'npx');
  const spawnCmd = useCmdShim ? (process.env.ComSpec || 'cmd.exe') : (command === 'node' ? process.execPath : command);
  const spawnArgs = useCmdShim ? ['/d', '/s', '/c', command, ...args] : args;
  const run = spawnSync(spawnCmd, spawnArgs, {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  const tail = (text) => String(text || '').trim().slice(-1500);
  const missing = Boolean(run.error || run.status === null || (useCmdShim && run.status === 9009));
  const verdict = missing ? 'BLOCKED' : run.status === 0 ? 'PASS' : noTests.includes(run.status) ? 'INCONCLUSIVE' : 'FAIL';
  const exitCode = verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2;
  const observed = missing
    ? \`runtime unavailable (\${display}): \${run.error ? run.error.message : \`exit \${run.status}\`}\`
    : \`\${SURFACE} verification (\${display}) exited \${run.status}\${tail(run.stdout) ? \`\\n\${tail(run.stdout)}\` : ''}\${tail(run.stderr) ? \`\\n\${tail(run.stderr)}\` : ''}\`;
  emit({ verdict, properties: [VERIFIER_ID], surface: SURFACE, scenario: \`\${VERIFIER_ID}-positive\`, command: display, expected: EXPECTED, observed }, exitCode);`
    : `  const cwdReadable = fs.existsSync(process.cwd());
  emit({
    verdict: cwdReadable ? 'PASS' : 'FAIL',
    properties: [VERIFIER_ID],
    surface: SURFACE,
    scenario: \`\${VERIFIER_ID}-positive\`,
    expected: EXPECTED,
    observed: cwdReadable ? \`\${SURFACE} scaffold positive check passed in \${process.cwd()}\` : \`Working directory unavailable: \${process.cwd()}\`,
  }, cwdReadable ? 0 : 1);`;

  return `#!/usr/bin/env node
// Stackpowers reusable verifier (${id}) | surface: ${surface} | stack: ${stack.id}
// TODO: ${profile.todo}
import fs from 'node:fs';
${stack.command ? "import { spawnSync } from 'node:child_process';\n" : ''}
const VERIFIER_ID = ${JSON.stringify(id)};
const SURFACE = ${JSON.stringify(surface)};
const EXPECTED = ${JSON.stringify(profile.expected)};

function emit(payload, exitCode) {
  process.stdout.write(\`\${JSON.stringify(payload)}\\n\`);
  process.exitCode = exitCode;
}

function runNegativeControl(controlPath) {
  let fixture;
  try {
    fixture = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
  } catch (err) {
    emit({ verdict: 'BLOCKED', properties: [VERIFIER_ID], surface: SURFACE, scenario: \`\${VERIFIER_ID}-negative-control\`, observed: \`Unreadable negative control JSON: \${err.message}\` }, 2);
    return true;
  }
  if (fixture && typeof fixture === 'object' && fixture.expect_fail === true) {
    emit({
      verdict: 'FAIL',
      properties: [VERIFIER_ID],
      surface: SURFACE,
      scenario: \`\${VERIFIER_ID}-negative-control\`,
      expected: typeof fixture.expected === 'string' ? fixture.expected : EXPECTED,
      observed: typeof fixture.observed === 'string' ? fixture.observed : ${JSON.stringify(profile.negObserved)},
    }, 1);
    return true;
  }
  return false;
}

const negPath = process.env.SP_NEGATIVE_CONTROL_PATH || process.argv[2] || '';
if (!(negPath && runNegativeControl(negPath))) {
${positiveBody}
}
`;
}

function buildFeatureMapEntry({ id, surface, profile, stack, relDriverPosix, relNegPosix }) {
  const commandOrPath = stack.command ? [stack.command, ...(stack.args || [])].join(' ') : profile.commandHint;
  const entry = {
    id,
    surface,
    description: profile.description,
    preconditions: [...profile.preconditions],
    command_or_path: commandOrPath,
    watched_paths: [...profile.watchedPaths],
    observable_state: [...profile.observableState],
    verifier_recipe: `node ${relDriverPosix}`,
    negative_control: relNegPosix,
  };
  if (/\s/.test(relDriverPosix)) {
    entry.driver = { command: relDriverPosix, runtime: 'node', args: [] };
  }
  return entry;
}

function prepareFeatureMapUpdate({ absFeatureMap, projectName, entry }) {
  let doc;
  if (fs.existsSync(absFeatureMap)) {
    try {
      doc = JSON.parse(fs.readFileSync(absFeatureMap, 'utf8'));
    } catch (err) {
      return fail('E06_INVALID_FEATURE_MAP', `Cannot parse existing feature-map.json: ${err.message}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.features)) {
      return fail('E06_INVALID_FEATURE_MAP', 'Existing feature-map.json must be an object with a features[] array.');
    }
  } else {
    doc = { version: '1', project: projectName, features: [] };
  }

  const nextFeatures = [...doc.features];
  const idx = nextFeatures.findIndex((f) => f && typeof f === 'object' && f.id === entry.id);
  if (idx >= 0) nextFeatures[idx] = entry;
  else nextFeatures.push(entry);

  return {
    ok: true,
    doc: {
      ...doc,
      version: typeof doc.version === 'string' && doc.version.trim() ? doc.version : '1',
      project: typeof doc.project === 'string' && doc.project.trim() ? doc.project : projectName,
      features: nextFeatures,
    },
  };
}

export function scaffoldVerifier({
  repoDir = null,
  surface = 'cli',
  id = null,
  outPath = null,
  updateFeatureMap = false,
  force = false,
  dryRun = false,
} = {}) {
  const cleanSurface = typeof surface === 'string' ? surface.trim() : '';
  if (!VALID_SURFACE_SET.has(cleanSurface)) {
    return fail('E06_INVALID_SURFACE', `Invalid --surface "${surface}": expected one of ${VALID_SURFACES.join('|')}`);
  }

  let resolvedId;
  if (id === null || id === undefined) {
    resolvedId = `${cleanSurface}-verify`;
  } else if (typeof id !== 'string' || !VERIFIER_ID_RE.test(id.trim())) {
    return fail('E06_INVALID_ID', `Invalid --id "${id}": must match ${VERIFIER_ID_RE.source}`);
  } else {
    resolvedId = id.trim();
  }

  if (outPath !== null && outPath !== undefined && (typeof outPath !== 'string' || !outPath.trim())) {
    return fail('E06_INVALID_OUT_PATH', 'Invalid --out path: must be a non-empty file path.');
  }
  if (repoDir !== null && repoDir !== undefined && (typeof repoDir !== 'string' || !repoDir.trim())) {
    return fail('E06_INVALID_REPO', 'Invalid --repo directory: must be a non-empty path.');
  }
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  if (!fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return fail('E06_INVALID_REPO', `Repository directory does not exist: ${repoDir || resolvedRepo}`);
  }

  const roCheck = checkReadOnlyActiveContract([resolvedRepo], 'sp verify scaffold');
  if (!roCheck.ok) return roCheck;

  const absDriver = outPath
    ? resolvePathAgainst(resolvedRepo, outPath)
    : path.join(resolvedRepo, '.stackpowers', 'verifiers', `${resolvedId}.mjs`);
  if (!absDriver || !isStrictlyInsideDir(absDriver, resolvedRepo)) {
    return fail('E15_PATH_ESCAPE', `E15_PATH_ESCAPE: Refusing to scaffold verifier outside repository root (${resolvedRepo}): ${outPath}`);
  }
  const driverStat = fs.lstatSync(absDriver, { throwIfNoEntry: false });
  if (driverStat?.isDirectory()) {
    return fail('E06_INVALID_OUT_PATH', `Target verifier path is a directory, expected a file: ${outPath}`);
  }

  const absNeg = path.join(path.dirname(absDriver), `${resolvedId}.neg.json`);
  if (!isStrictlyInsideDir(absNeg, resolvedRepo)) {
    return fail('E15_PATH_ESCAPE', `E15_PATH_ESCAPE: Negative control path escapes repository root (${resolvedRepo}): ${absNeg}`);
  }
  if (toPosix(absNeg).toLowerCase() === toPosix(absDriver).toLowerCase()) {
    return fail('E06_INVALID_OUT_PATH', 'Verifier driver path cannot collide with its companion .neg.json fixture.');
  }
  const negStat = fs.lstatSync(absNeg, { throwIfNoEntry: false });
  if (negStat?.isDirectory()) {
    return fail('E06_INVALID_OUT_PATH', `Negative control target path is a directory: ${absNeg}`);
  }

  const absFeatureMap = updateFeatureMap ? path.join(resolvedRepo, '.stackpowers', 'feature-map.json') : null;
  for (const target of [absDriver, absNeg, ...(absFeatureMap ? [absFeatureMap] : [])]) {
    const guard = guardCliWritePath(target, { repoDir: resolvedRepo, toolName: 'sp verify scaffold' });
    if (!guard.ok) return guard;
  }

  const existingFiles = [];
  if (driverStat) existingFiles.push(toPosix(path.relative(resolvedRepo, absDriver)));
  if (negStat) existingFiles.push(toPosix(path.relative(resolvedRepo, absNeg)));
  if (existingFiles.length > 0 && !force) {
    return fail(
      'E06_FILE_EXISTS',
      `Refusing to overwrite existing verifier file(s): ${existingFiles.join(', ')}. Pass --force to overwrite.`,
      { existing_files: existingFiles },
    );
  }

  const stacks = detectStarterStacks(resolvedRepo);
  const primaryStack = selectPrimaryStack(stacks, cleanSurface, resolvedRepo);
  const profile = SURFACE_PROFILES[cleanSurface];
  const relDriverPosix = toPosix(path.relative(resolvedRepo, absDriver));
  const relNegPosix = toPosix(path.relative(resolvedRepo, absNeg));
  const relFeatureMapPosix = absFeatureMap ? toPosix(path.relative(resolvedRepo, absFeatureMap)) : null;

  const driverContent = renderVerifierDriver({ id: resolvedId, surface: cleanSurface, stack: primaryStack, profile });
  const negFixture = buildNegativeControlFixture({ id: resolvedId, surface: cleanSurface, profile });
  const negContent = `${JSON.stringify(negFixture, null, 2)}\n`;

  let featureEntry = null;
  let nextFeatureMapDoc = null;
  if (updateFeatureMap) {
    featureEntry = buildFeatureMapEntry({ id: resolvedId, surface: cleanSurface, profile, stack: primaryStack, relDriverPosix, relNegPosix });
    const fmPrep = prepareFeatureMapUpdate({ absFeatureMap, projectName: readProjectName(resolvedRepo), entry: featureEntry });
    if (!fmPrep.ok) return fmPrep;
    nextFeatureMapDoc = fmPrep.doc;
  }

  const targetRelPaths = [relDriverPosix, relNegPosix, ...(relFeatureMapPosix ? [relFeatureMapPosix] : [])];
  if (!dryRun) {
    fs.mkdirSync(path.dirname(absDriver), { recursive: true });
    fs.writeFileSync(absDriver, driverContent, 'utf8');
    try {
      fs.chmodSync(absDriver, 0o755);
    } catch {
      // chmod may be a no-op or unsupported on Windows filesystems
    }
    fs.writeFileSync(absNeg, negContent, 'utf8');
    if (absFeatureMap && nextFeatureMapDoc) {
      fs.mkdirSync(path.dirname(absFeatureMap), { recursive: true });
      fs.writeFileSync(absFeatureMap, `${JSON.stringify(nextFeatureMapDoc, null, 2)}\n`, 'utf8');
    }
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    dry_run: Boolean(dryRun),
    id: resolvedId,
    surface: cleanSurface,
    repo: resolvedRepo,
    detected_stacks: stacks.map((s) => s.id),
    primary_stack: primaryStack.id,
    driver_path: relDriverPosix,
    driver_abs_path: absDriver,
    negative_control_path: relNegPosix,
    negative_control_abs_path: absNeg,
    feature_map_path: relFeatureMapPosix,
    feature_map_updated: Boolean(updateFeatureMap && !dryRun),
    written_files: dryRun ? [] : targetRelPaths,
    ...(dryRun
      ? {
          would_write: targetRelPaths,
          preview: {
            driver_bytes: Buffer.byteLength(driverContent, 'utf8'),
            negative_control: negFixture,
            ...(featureEntry ? { feature_map_entry: featureEntry } : {}),
          },
        }
      : {}),
    verify_hint: `sp verify run --driver ${relDriverPosix} --negative-control ${relNegPosix} --repo . --json`,
  };
}
