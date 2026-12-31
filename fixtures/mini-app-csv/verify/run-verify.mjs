#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReceipt } from '../../../tools/lib/evidence/receipt.mjs';
import { resolveGitHead } from '../../../tools/lib/evidence/git-digest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FIXTURE_ROOT, '..', '..');

function parseArgs(argv) {
  const opts = { variant: 'positive', repo: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a.startsWith('--') && i + 1 < argv.length) {
      opts[a.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return opts;
}

export function verifyVariant({ variant = 'positive', repoDir = null, logDir = null, headSha = null } = {}) {
  const hasRepo = typeof repoDir === 'string' && repoDir.trim().length > 0;
  const variantDir = hasRepo
    ? path.resolve(repoDir.trim())
    : path.join(FIXTURE_ROOT, 'variants', variant);
  if (!fs.existsSync(variantDir)) {
    throw new Error(hasRepo ? `Target repository directory does not exist: ${variantDir}` : `Unknown fixture variant: ${variant}`);
  }
  const targetLabel = hasRepo ? `repo:${path.basename(variantDir)}` : variant;

  const contract = JSON.parse(fs.readFileSync(path.join(FIXTURE_ROOT, 'contract.json'), 'utf8'));
  const workDir = logDir
    ? path.resolve(logDir)
    : path.join(REPO_ROOT, '.stackpowers', 'runs', hasRepo ? `mini-app-csv-repo-${path.basename(variantDir)}` : `mini-app-csv-${variant}`);
  fs.mkdirSync(workDir, { recursive: true });

  const inputPath = path.join(workDir, 'rows.json');
  const outCsvPath = path.join(workDir, 'filtered.csv');
  const emptyCsvPath = path.join(workDir, 'empty.csv');
  const logPath = path.join(workDir, 'verify.log');

  const sampleRows = [
    { id: 1, name: 'Alice, Jr.', note: 'Says "hi"\nline2', team: 'core' },
    { id: 2, name: 'Bob', note: 'plain', team: 'ops' },
    { id: 3, name: 'Cara', note: 'comma,here', team: 'core' },
  ];
  fs.writeFileSync(inputPath, JSON.stringify(sampleRows, null, 2), 'utf8');

  // 1. Run variant unit test
  const unitTestFile = path.join(variantDir, 'test', 'unit.test.mjs');
  let unitTestPassed = false;
  let unitTestOut = '';
  try {
    unitTestOut = execFileSync(process.execPath, ['--test', unitTestFile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    unitTestPassed = true;
  } catch (err) {
    unitTestOut = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
  }

  // 2. Run real CLI product path & read actual bytes back from disk
  const cliBin = path.join(variantDir, 'bin', 'csv-export.mjs');
  let cliPassed = false;
  let cliDetail = '';
  const expectedFiltered =
    'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\nCara,"comma,here",3\n';
  const expectedEmpty = 'id,name\n';

  try {
    execFileSync(
      process.execPath,
      [cliBin, '--input', inputPath, '--where', 'team=core', '--columns', 'name,note,id', '--out', outCsvPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    execFileSync(
      process.execPath,
      [cliBin, '--input', inputPath, '--where', 'team=missing', '--columns', 'id,name', '--out', emptyCsvPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const actualFiltered = fs.existsSync(outCsvPath) ? fs.readFileSync(outCsvPath, 'utf8') : '';
    const actualEmpty = fs.existsSync(emptyCsvPath) ? fs.readFileSync(emptyCsvPath, 'utf8') : '';
    if (actualFiltered === expectedFiltered && actualEmpty === expectedEmpty) {
      cliPassed = true;
      cliDetail = 'CLI filtered CSV + empty CSV matched expected RFC-4180 bytes and column order';
    } else {
      cliDetail = `CLI CSV mismatch. Got filtered=${JSON.stringify(actualFiltered)} empty=${JSON.stringify(actualEmpty)}`;
    }
  } catch (err) {
    cliDetail = `CLI execution failed: ${err.stderr || err.message}`;
  }

  // 3. Scope/non-goal check against contract.json (catches E02 overengineering)
  const forbidden = contract.scope?.forbidden_abstractions || [];
  const srcPath = path.join(variantDir, 'src', 'csv-export.mjs');
  const srcText = fs.existsSync(srcPath) ? fs.readFileSync(srcPath, 'utf8') : '';
  const scopeViolations = forbidden.filter((token) => new RegExp(`\\b${token}\\b`, 'i').test(srcText));
  const scopeClean = scopeViolations.length === 0;

  const overallPass = unitTestPassed && cliPassed && scopeClean;
  const verdict = overallPass ? 'PASS' : 'FAIL';

  const summaryLog = [
    `variant=${targetLabel}`,
    `unitTestPassed=${unitTestPassed}`,
    `cliPassed=${cliPassed}`,
    `scopeClean=${scopeClean}`,
    `scopeViolations=${JSON.stringify(scopeViolations)}`,
    `cliDetail=${cliDetail}`,
    `unitTestOut=${unitTestOut.replace(/\r?\n/g, ' | ')}`,
  ].join('\n');
  fs.writeFileSync(logPath, `${summaryLog}\n`, 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: headSha || (hasRepo ? resolveGitHead(variantDir) : null) || resolveGitHead(REPO_ROOT) || 'fixture-working-tree',
    verifierId: 'mini-app-csv-verifier',
    verifierPath: __filename,
    scenario: hasRepo ? 'mini-app-csv:repo' : `mini-app-csv:${variant}`,
    properties: ['rfc4180-escaping', 'column-order', 'empty-result-header', 'scope-integrity'],
    environment: `${process.platform} node ${process.version}`,
    command: hasRepo
      ? `node fixtures/mini-app-csv/verify/run-verify.mjs --repo ${variantDir}`
      : `node fixtures/mini-app-csv/verify/run-verify.mjs --variant ${variant}`,
    exitStatus: overallPass ? 0 : 1,
    expected: 'Unit tests pass, real CLI CSV bytes match RFC-4180 + column order, zero contract non-goal violations',
    observed: `unit=${unitTestPassed}, cli=${cliPassed}, scopeClean=${scopeClean}${scopeViolations.length ? ` (forbidden=${scopeViolations.join(',')})` : ''} — ${cliDetail}`,
    artifacts: [logPath],
    verdict,
    actor: 'mini-app-csv-verifier',
  });

  return {
    variant: targetLabel,
    ...(hasRepo ? { repoDir: variantDir } : {}),
    verdict,
    exitCode: overallPass ? 0 : 1,
    unitTestPassed,
    cliPassed,
    scopeClean,
    scopeViolations,
    receipt,
    logPath,
  };
}

function realOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
const isMain = Boolean(process.argv[1]) && realOrResolve(process.argv[1]) === realOrResolve(__filename);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const res = verifyVariant({ variant: opts.variant, repoDir: opts.repo || null, logDir: opts['log-dir'] || null });
  if (opts['out-receipt']) {
    const outAbs = path.resolve(opts['out-receipt']);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${JSON.stringify(res.receipt, null, 2)}\n`, 'utf8');
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `verify(${res.variant}): ${res.verdict} unit=${res.unitTestPassed} cli=${res.cliPassed} scopeClean=${res.scopeClean}\n`,
    );
  }
  process.exit(res.exitCode);
}
