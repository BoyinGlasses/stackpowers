import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initContract } from '../tools/lib/contract/init.mjs';
import { resolveGitTreeSha } from '../tools/lib/evidence/git-digest.mjs';
import {
  REPO_ROOT,
  buildContractFixture,
  gitHeadSha,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  runSp,
} from './e2e/_helpers.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function matchesSchemaType(value, expectedType) {
  if (Array.isArray(expectedType)) {
    return expectedType.some((t) => matchesSchemaType(value, t));
  }
  switch (expectedType) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

function validateAgainstSchema(schema, value, pointer = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.oneOf) {
    const branchErrors = schema.oneOf.map((branch) => validateAgainstSchema(branch, value, pointer));
    const matches = branchErrors.filter((errs) => errs.length === 0).length;
    if (matches !== 1) {
      errors.push(`${pointer}: expected exactly 1 matching oneOf branch, got ${matches}`);
    }
    return errors;
  }

  if (schema.type && !matchesSchemaType(value, schema.type)) {
    errors.push(`${pointer}: expected type ${JSON.stringify(schema.type)}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${pointer}: value ${JSON.stringify(value)} not in enum`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer}: string shorter than minLength ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${pointer}: string failed pattern ${schema.pattern}`);
    }
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${pointer}: number below minimum ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer}: array shorter than minItems ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(schema.items, item, `${pointer}[${idx}]`));
      });
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req)) {
          errors.push(`${pointer}: missing required property "${req}"`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, key)) {
          errors.push(...validateAgainstSchema(propSchema, value[key], `${pointer}.${key}`));
        }
      }
    }
  }
  return errors;
}

test('contract.schema.json defines optional boolean verification.tree_equivalence and rejects non-booleans', () => {
  const schema = readJson(path.join(REPO_ROOT, 'schemas', 'contract.schema.json'));
  const verificationObjSchema = schema.properties.verification.oneOf[1];
  const prop = verificationObjSchema.properties.tree_equivalence;

  assert.ok(prop, 'Expected verification.oneOf[1].properties.tree_equivalence');
  assert.equal(prop.type, 'boolean');
  assert.equal(typeof prop.description, 'string');
  assert.ok(prop.description.trim().length > 10);
  assert.deepEqual(verificationObjSchema.required, ['strategy']);

  const base = buildContractFixture({
    id: 'schema-tree-equiv',
    verification: { strategy: 'cli', driver: 'node verify.mjs' },
  });
  assert.deepEqual(validateAgainstSchema(schema, base), []);

  for (const validVal of [true, false]) {
    const candidate = { ...base, verification: { ...base.verification, tree_equivalence: validVal } };
    assert.deepEqual(
      validateAgainstSchema(schema, candidate),
      [],
      `Expected tree_equivalence=${JSON.stringify(validVal)} to pass schema validation`,
    );
  }

  for (const invalidVal of ['true', 'false', 1, 0, null, {}, []]) {
    const candidate = { ...base, verification: { ...base.verification, tree_equivalence: invalidVal } };
    const errs = validateAgainstSchema(schema, candidate);
    assert.ok(
      errs.length > 0,
      `Expected non-boolean tree_equivalence=${JSON.stringify(invalidVal)} to fail schema validation`,
    );
  }
});

test('sp contract init --tree-equivalence writes verification.tree_equivalence=true, omits by default, and appears in --help', (t) => {
  const helpTop = runSp(['--help']);
  assert.equal(helpTop.status, 0);
  assert.match(helpTop.stdout, /--tree-equivalence/);

  const helpContract = runSp(['contract', '--help', '--json']);
  assert.equal(helpContract.status, 0, helpContract.stdout + helpContract.stderr);
  assert.match(helpContract.json.usage, /--tree-equivalence/);

  const repoDefault = makeTempDir('sp-v110-default-', { t });
  const defRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoDefault,
    '--json',
  ]);
  assert.equal(defRes.status, 0, defRes.stdout + defRes.stderr);
  assert.equal(defRes.json.saved, true);
  assert.equal(Object.hasOwn(defRes.json.contract.verification, 'tree_equivalence'), false);
  const savedDefault = readJson(path.join(repoDefault, '.stackpowers', 'contract.json'));
  assert.equal(Object.hasOwn(savedDefault.verification, 'tree_equivalence'), false);

  const repoEnabled = makeTempDir('sp-v110-enabled-', { t });
  const enRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoEnabled,
    '--tree-equivalence',
    '--json',
  ]);
  assert.equal(enRes.status, 0, enRes.stdout + enRes.stderr);
  assert.equal(enRes.json.saved, true);
  assert.equal(enRes.json.contract.verification.tree_equivalence, true);
  const savedEnabled = readJson(path.join(repoEnabled, '.stackpowers', 'contract.json'));
  assert.equal(savedEnabled.verification.tree_equivalence, true);

  const repoExplicitFalse = makeTempDir('sp-v110-false-', { t });
  const falseRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoExplicitFalse,
    '--tree-equivalence=false',
    '--json',
  ]);
  assert.equal(falseRes.status, 0, falseRes.stdout + falseRes.stderr);
  assert.equal(Object.hasOwn(falseRes.json.contract.verification, 'tree_equivalence'), false);

  const repoBadFlag = makeTempDir('sp-v110-badflag-', { t });
  const badRes = runSp([
    'contract', 'init',
    '--prompt', 'Fix parser escaping bug in src/parser.mjs',
    '--repo', repoBadFlag,
    '--tree-equivalence=bogus',
    '--json',
  ]);
  assert.equal(badRes.status, 2, badRes.stdout + badRes.stderr);
  assert.equal(badRes.json.ok, false);
  assert.equal(badRes.json.saved, false);

  const apiEnabled = initContract({
    prompt: 'Fix parser escaping bug in src/parser.mjs',
    repoDir: repoBadFlag,
    dryRun: true,
    treeEquivalence: true,
  });
  assert.equal(apiEnabled.ok, true);
  assert.equal(apiEnabled.contract.verification.tree_equivalence, true);

  const apiInvalid = initContract({
    prompt: 'Fix parser escaping bug in src/parser.mjs',
    repoDir: repoBadFlag,
    dryRun: true,
    treeEquivalence: 'yes',
  });
  assert.equal(apiInvalid.ok, false);
  assert.equal(apiInvalid.exitCode, 2);
});

test('E2E: sp verify run + git amend/empty commit passes with --tree-equivalence and fails E07_STALE_EVIDENCE when omitted', (t) => {
  const seedRepo = (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { answer } from './src/app.mjs';\nassert.equal(answer, 42);\nconsole.log(JSON.stringify({ verdict: 'PASS' }));\n",
      'utf8',
    );
  };

  // Scenario 1: Contract initialized WITH --tree-equivalence passes after tree-preserving amend & empty commit
  const eqRepo = makeTempGitRepo(seedRepo, { t, prefix: 'sp-v110-e2e-eq-' });
  const eqContractPath = path.join(eqRepo, '.stackpowers', 'contract.json');
  const eqReceiptPath = path.join(eqRepo, '.stackpowers', 'runs', 'receipt.json');

  const eqInit = runSp([
    'contract', 'init',
    '--prompt', 'Fix answer calculation in src/app.mjs',
    '--repo', eqRepo,
    '--allow-paths', 'src/**',
    '--driver', 'node verify.mjs',
    '--tree-equivalence',
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqInit.status, 0, eqInit.stdout + eqInit.stderr);
  assert.equal(eqInit.json.contract.verification.tree_equivalence, true);

  const head1 = gitHeadSha(eqRepo);
  const tree1 = resolveGitTreeSha(eqRepo, head1);
  assert.match(tree1 || '', /^[0-9a-f]{40}$/);

  const eqVerify = runSp([
    'verify', 'run',
    '--contract', eqContractPath,
    '--repo', eqRepo,
    '--out', eqReceiptPath,
    '--actor', 'verifier-ind',
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqVerify.status, 0, eqVerify.stdout + eqVerify.stderr);
  assert.equal(eqVerify.json.verdict, 'PASS');
  assert.equal(eqVerify.json.receipt.artifact.kind, 'git-commit');
  assert.equal(eqVerify.json.receipt.artifact.identity, head1);
  assert.equal(eqVerify.json.receipt.artifact.tree_sha, tree1);

  // Amend commit message only: HEAD SHA changes, HEAD^{tree} stays identical
  git(eqRepo, ['commit', '--amend', '-m', 'chore: reword commit message preserving tree']);
  const amendedHead = gitHeadSha(eqRepo);
  assert.notEqual(amendedHead, head1);
  assert.equal(resolveGitTreeSha(eqRepo, amendedHead), tree1);

  const eqFreshAmend = runSp([
    'evidence', 'check-freshness',
    '--receipt', eqReceiptPath,
    '--contract', eqContractPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqFreshAmend.status, 0, eqFreshAmend.stdout + eqFreshAmend.stderr);
  assert.equal(eqFreshAmend.json.fresh, true);
  assert.equal(eqFreshAmend.json.tree_equivalence, true);

  const eqGateAmend = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateAmend.status, 0, eqGateAmend.stdout + eqGateAmend.stderr);
  assert.equal(eqGateAmend.json.verdict, 'PASS');

  // Empty commit also preserves HEAD^{tree}
  git(eqRepo, ['commit', '--allow-empty', '-m', 'chore: empty commit preserving tree']);
  const emptyHead = gitHeadSha(eqRepo);
  assert.notEqual(emptyHead, amendedHead);
  assert.equal(resolveGitTreeSha(eqRepo, emptyHead), tree1);

  const eqGateEmpty = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateEmpty.status, 0, eqGateEmpty.stdout + eqGateEmpty.stderr);
  assert.equal(eqGateEmpty.json.verdict, 'PASS');

  // Content change mutates HEAD^{tree} -> must STILL fail E07_STALE_EVIDENCE
  fs.writeFileSync(path.join(eqRepo, 'src', 'app.mjs'), 'export const answer = 43;\n', 'utf8');
  git(eqRepo, ['add', 'src/app.mjs']);
  git(eqRepo, ['commit', '-m', 'feat: mutate tree content']);
  assert.notEqual(resolveGitTreeSha(eqRepo, 'HEAD'), tree1);

  const eqGateChanged = runSp([
    'gate', 'evaluate',
    '--contract', eqContractPath,
    '--receipt', eqReceiptPath,
    '--repo', eqRepo,
    '--json',
  ], { cwd: eqRepo });
  assert.equal(eqGateChanged.status, 1, eqGateChanged.stdout + eqGateChanged.stderr);
  assert.equal(eqGateChanged.json.verdict, 'FAIL');
  assert.ok(
    eqGateChanged.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'),
    JSON.stringify(eqGateChanged.json),
  );

  // Scenario 2: Default contract (tree_equivalence omitted) fails E07_STALE_EVIDENCE on identical tree_sha amend
  const strictRepo = makeTempGitRepo(seedRepo, { t, prefix: 'sp-v110-e2e-strict-' });
  const strictContractPath = path.join(strictRepo, '.stackpowers', 'contract.json');
  const strictReceiptPath = path.join(strictRepo, '.stackpowers', 'runs', 'receipt.json');

  const strictInit = runSp([
    'contract', 'init',
    '--prompt', 'Fix answer calculation in src/app.mjs',
    '--repo', strictRepo,
    '--allow-paths', 'src/**',
    '--driver', 'node verify.mjs',
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictInit.status, 0, strictInit.stdout + strictInit.stderr);
  assert.equal(Object.hasOwn(strictInit.json.contract.verification, 'tree_equivalence'), false);

  const strictHead1 = gitHeadSha(strictRepo);
  const strictTree1 = resolveGitTreeSha(strictRepo, strictHead1);

  const strictVerify = runSp([
    'verify', 'run',
    '--contract', strictContractPath,
    '--repo', strictRepo,
    '--out', strictReceiptPath,
    '--actor', 'verifier-ind',
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictVerify.status, 0, strictVerify.stdout + strictVerify.stderr);
  assert.equal(strictVerify.json.verdict, 'PASS');
  assert.equal(strictVerify.json.receipt.artifact.tree_sha, strictTree1);

  git(strictRepo, ['commit', '--amend', '-m', 'chore: reword commit message without opt-in']);
  assert.notEqual(gitHeadSha(strictRepo), strictHead1);
  assert.equal(resolveGitTreeSha(strictRepo, 'HEAD'), strictTree1);

  const strictFresh = runSp([
    'evidence', 'check-freshness',
    '--receipt', strictReceiptPath,
    '--contract', strictContractPath,
    '--repo', strictRepo,
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictFresh.status, 1, strictFresh.stdout + strictFresh.stderr);
  assert.equal(strictFresh.json.fresh, false);
  assert.equal(strictFresh.json.code, 'E07');

  const strictGate = runSp([
    'gate', 'evaluate',
    '--contract', strictContractPath,
    '--receipt', strictReceiptPath,
    '--repo', strictRepo,
    '--json',
  ], { cwd: strictRepo });
  assert.equal(strictGate.status, 1, strictGate.stdout + strictGate.stderr);
  assert.equal(strictGate.json.verdict, 'FAIL');
  assert.ok(
    strictGate.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'),
    JSON.stringify(strictGate.json),
  );
});
