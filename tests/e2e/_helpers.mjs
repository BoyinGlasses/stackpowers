import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from '../_git-fixture-cache.mjs';
import { computeExecutionWitness } from '../../tools/lib/witness.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const BASELINE_BUNDLE_PATHS = [
  'LICENSE',
  'UPSTREAM.md',
  'README.md',
  'package.json',
  'plugin.json',
  'hooks.json',
  'index.js',
  '.gitignore',
  '.claude-plugin',
  '.codex-plugin',
  '.agents',
  '.opencode',
  'hooks',
  'rules',
  'assets',
  'schemas',
  'templates',
  'registry',
  'skills',
  'tools',
  'bin',
];

export function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

export function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function removeTempDir(dir) {
  if (!dir) return;
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

export function makeTempDir(prefix = 'sp-e2e-', opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (opts?.t && typeof opts.t.after === 'function') {
    opts.t.after(() => removeTempDir(dir));
  }
  return dir;
}

function resolveWindowsBinary(bin) {
  if (process.platform !== 'win32') return { cmd: bin, prefixArgs: [] };
  if (bin === process.execPath) return { cmd: bin, prefixArgs: [] };
  if (/\.(cmd|bat)$/i.test(bin)) return { cmd: 'cmd.exe', prefixArgs: ['/d', '/c', bin] };
  if (/\.(exe|com)$/i.test(bin) || path.isAbsolute(bin)) return { cmd: bin, prefixArgs: [] };

  const whereRes = spawnSync('where.exe', [bin], { encoding: 'utf8', shell: false });
  if (whereRes.status === 0 && typeof whereRes.stdout === 'string') {
    const first = whereRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first) {
      if (/\.(cmd|bat)$/i.test(first)) {
        return { cmd: 'cmd.exe', prefixArgs: ['/d', '/c', first] };
      }
      return { cmd: first, prefixArgs: [] };
    }
  }
  return { cmd: bin, prefixArgs: [] };
}

export const DEFAULT_E2E_TIMEOUT_MS = 30000;

export function resolveDefaultE2eTimeoutMs(env = process.env) {
  const raw = env?.STACKPOWERS_E2E_TIMEOUT_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_E2E_TIMEOUT_MS;
}

export function runCmd(bin, args = [], opts = {}) {
  const env = opts.baseEnv
    ? { ...opts.baseEnv, ...(opts.env || {}) }
    : { ...process.env, ...(opts.env || {}) };
  const { cmd, prefixArgs } = resolveWindowsBinary(bin);

  const res = spawnSync(cmd, [...prefixArgs, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: opts.timeout ?? resolveDefaultE2eTimeoutMs(process.env),
    input: opts.input,
  });

  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  let json = null;
  let parseError = null;
  const trimmed = stdout.trim();
  if (trimmed) {
    try {
      json = JSON.parse(trimmed);
    } catch (err) {
      parseError = err;
    }
  }

  return {
    status: res.status,
    stdout,
    stderr,
    json,
    parseError,
    signal: res.signal ?? null,
    error: res.error ?? null,
  };
}

export function runSp(args = [], opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const spPath = path.join(repoRoot, 'bin', 'sp.mjs');
  return runCmd(process.execPath, [spPath, ...args], {
    ...opts,
    cwd: opts.cwd || repoRoot,
  });
}

export function runHook(relPath = 'hooks/session-start.mjs', opts = {}) {
  const env = { ...(opts.baseEnv || process.env) };
  if (opts.inheritHookEnv !== true) {
    delete env.AGY_PLUGIN_ROOT;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.PLUGIN_ROOT;
    delete env.GEMINI_HOME;
    delete env.__STACKPOWERS_AGY_HOOK__;
  }
  if (opts.env) {
    Object.assign(env, opts.env);
  }
  const root = opts.pluginRoot || opts.cwd || REPO_ROOT;
  const hookPath = path.resolve(root, relPath);
  return runCmd(process.execPath, [hookPath, ...(opts.args || [])], {
    ...opts,
    cwd: opts.cwd || root,
    baseEnv: env,
    env: {},
  });
}

export function gitHeadSha(dir) {
  const res = runCmd('git', ['rev-parse', 'HEAD'], { cwd: dir });
  assert.equal(res.status, 0, `git rev-parse HEAD failed in ${dir}: ${res.stderr}`);
  return res.stdout.trim();
}

// Gate fixtures exercise receipt binding, not a generated application's own test suite.
export function seedGateVerifier(dir, relative = 'verify/run-verify.mjs') {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['rev-parse', '--verify', 'HEAD']);\n", { flag: 'wx' });
}

export function makeTempGitRepo(seedFn, opts = {}) {
  const dir = makeTempDir(opts.prefix || 'sp-e2e-repo-', opts);
  const useSeededEmpty = typeof seedFn !== 'function' && opts.initialCommit !== false;
  cloneCachedGitRepo(dir, {
    userName: 'Stackpowers E2E',
    userEmail: 'e2e@stackpowers.local',
    commitSeed: useSeededEmpty,
  });

  if (typeof seedFn === 'function') {
    seedFn(dir);
  }

  if (opts.initialCommit !== false && !useSeededEmpty) {
    const addRes = runCmd('git', ['add', '-A'], { cwd: dir });
    assert.equal(addRes.status, 0, `git add -A failed: ${addRes.stderr}`);
    const commitRes = runCmd('git', ['commit', '--allow-empty', '-m', 'chore: initial fixture'], { cwd: dir });
    assert.equal(commitRes.status, 0, `git commit failed: ${commitRes.stderr}`);
  }

  return dir;
}

export function copyRepoSubset(destDir, includePaths, opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  fs.mkdirSync(destDir, { recursive: true });
  const isDefault = includePaths === undefined || includePaths === null;
  const targets = isDefault ? BASELINE_BUNDLE_PATHS : includePaths;

  for (const rel of targets) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(destDir, rel);
    if (!fs.existsSync(src)) {
      if (isDefault || opts.ignoreMissing) continue;
      throw new Error(`copyRepoSubset: missing source path ${src}`);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
  }
  return destDir;
}

export function parseSkillFrontmatter(p) {
  const str = String(p);
  const isFile = !str.includes('\n') && !str.includes('\r') && fs.existsSync(str);
  const markdown = isFile ? fs.readFileSync(str, 'utf8') : str;
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { hasFrontmatter: false, keys: [], frontmatter: {}, body: markdown };
  }

  const raw = match[1];
  const body = match[2];
  const keys = [];
  const frontmatter = {};
  let currentKey = null;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyMatch && !/^\s/.test(line)) {
      currentKey = keyMatch[1];
      if (!keys.includes(currentKey)) keys.push(currentKey);
      let val = keyMatch[2].trim();
      if (/^(>[+-]?|\|[+-]?)$/.test(val)) {
        val = '';
      } else if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      frontmatter[currentKey] = val;
    } else if (currentKey && /^\s+/.test(line)) {
      const prev = frontmatter[currentKey];
      frontmatter[currentKey] = prev ? `${prev}\n${line.trim()}` : line.trim();
    }
  }

  return { hasFrontmatter: true, keys, frontmatter, body };
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function getJsonType(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return 'non-finite-number';
    return Number.isInteger(val) ? 'integer' : 'number';
  }
  return typeof val;
}

function matchesType(val, expectedType) {
  const actual = getJsonType(val);
  if (expectedType === 'number') return actual === 'number' || actual === 'integer';
  return actual === expectedType;
}

function validateNode(val, schema, loc, errors) {
  if (!schema || typeof schema !== 'object') return;

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqual(val, schema.const)) {
      errors.push(`${loc}: must equal const ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => deepEqual(val, item))) {
      errors.push(`${loc}: must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesType(val, t))) {
      errors.push(`${loc}: expected type ${JSON.stringify(schema.type)}, got ${getJsonType(val)}`);
      return;
    }
  }

  if (typeof val === 'string') {
    if (typeof schema.minLength === 'number') {
      const len = [...val].length;
      if (len < schema.minLength) {
        errors.push(`${loc}: string length ${len} < minLength ${schema.minLength}`);
      }
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(val)) {
        errors.push(`${loc}: string ${JSON.stringify(val)} does not match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      errors.push(`${loc}: non-finite number ${String(val)} is not a valid JSON number`);
    } else {
      if (typeof schema.minimum === 'number' && val < schema.minimum) {
        errors.push(`${loc}: ${val} < minimum ${schema.minimum}`);
      }
      if (typeof schema.maximum === 'number' && val > schema.maximum) {
        errors.push(`${loc}: ${val} > maximum ${schema.maximum}`);
      }
    }
  }

  if (Array.isArray(val)) {
    if (typeof schema.minItems === 'number' && val.length < schema.minItems) {
      errors.push(`${loc}: array length ${val.length} < minItems ${schema.minItems}`);
    }
    if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < val.length; i += 1) {
        validateNode(val[i], schema.items, `${loc}[${i}]`, errors);
      }
    }
  }

  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const keys = Object.keys(val);
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push(`${loc}: property count ${keys.length} < minProperties ${schema.minProperties}`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(val, reqKey)) {
          errors.push(`${loc}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(val, k)) {
        validateNode(val[k], propSchema, `${loc}.${k}`, errors);
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          errors.push(`${loc}: additional property "${k}" is not allowed`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          validateNode(val[k], schema.additionalProperties, `${loc}.${k}`, errors);
        }
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    const branchErrors = [];
    for (const sub of schema.oneOf) {
      const subErrs = [];
      validateNode(val, sub, loc, subErrs);
      if (subErrs.length === 0) matches += 1;
      else branchErrors.push(subErrs.join('; '));
    }
    if (matches !== 1) {
      errors.push(`${loc}: expected exactly 1 oneOf branch to match, got ${matches} (${branchErrors.join(' | ')})`);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let matches = 0;
    const branchErrors = [];
    for (const sub of schema.anyOf) {
      const subErrs = [];
      validateNode(val, sub, loc, subErrs);
      if (subErrs.length === 0) matches += 1;
      else branchErrors.push(subErrs.join('; '));
    }
    if (matches < 1) {
      errors.push(`${loc}: expected at least 1 anyOf branch to match (${branchErrors.join(' | ')})`);
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateNode(val, sub, loc, errors);
    }
  }
}

export function validateAgainstSchema(obj, schemaObj) {
  const errors = [];
  validateNode(obj, schemaObj, '$', errors);
  return { valid: errors.length === 0, errors };
}

export function loadSchema(name) {
  const filename = name.endsWith('.schema.json') ? name : `${name}.schema.json`;
  return readJson(path.join(REPO_ROOT, 'schemas', filename));
}

export function assertValidSchema(obj, schemaObj, label = 'artifact') {
  const res = validateAgainstSchema(obj, schemaObj);
  assert.equal(res.valid, true, `${label} failed schema validation:\n${res.errors.join('\n')}`);
  return res;
}

const CAPABILITY_KINDS = new Set([
  'meta',
  'skill',
  'playbook',
  'principle',
  'lens',
  'role',
  'reference',
  'tool',
  'hook',
  'adapter',
  'integration',
]);
const CAPABILITY_RIGORS = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
const CAPABILITY_EXECUTORS = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
const CAPABILITY_DECISIONS = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);

export function validateCapabilityEntry(entry, label = 'capability') {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: [`${label}: must be an object`] };
  }
  if (typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(entry.id)) {
    errors.push(`${label}: invalid id ${JSON.stringify(entry.id)}`);
  }
  if (!CAPABILITY_KINDS.has(entry.kind)) {
    errors.push(`${label}: invalid kind ${JSON.stringify(entry.kind)}`);
  }
  if (typeof entry.path !== 'string' || entry.path.length === 0) {
    errors.push(`${label}: missing path`);
  }
  if (!Array.isArray(entry.routes) || entry.routes.length === 0 || !entry.routes.every((r) => typeof r === 'string' && r.length > 0)) {
    errors.push(`${label}: routes must be a non-empty string array`);
  }
  if (!CAPABILITY_RIGORS.has(entry.rigor_min)) {
    errors.push(`${label}: invalid rigor_min ${JSON.stringify(entry.rigor_min)}`);
  }
  if (!CAPABILITY_EXECUTORS.has(entry.executor)) {
    errors.push(`${label}: invalid executor ${JSON.stringify(entry.executor)}`);
  }
  if (typeof entry.upstream_source !== 'string' || entry.upstream_source.length === 0) {
    errors.push(`${label}: missing upstream_source`);
  }
  if (!CAPABILITY_DECISIONS.has(entry.upstream_decision)) {
    errors.push(`${label}: invalid upstream_decision ${JSON.stringify(entry.upstream_decision)}`);
  }
  return { valid: errors.length === 0, errors };
}

export function validateCapabilityRegistry(reg, label = 'registry/capabilities.json') {
  const errors = [];
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
    return { valid: false, errors: [`${label}: must be an object`] };
  }
  if (typeof reg.version !== 'string' || reg.version.length === 0) {
    errors.push(`${label}: missing version`);
  }
  if (!Array.isArray(reg.capabilities) || reg.capabilities.length === 0) {
    errors.push(`${label}: capabilities must be a non-empty array`);
  } else {
    for (const c of reg.capabilities) {
      const res = validateCapabilityEntry(c, `${label}[${c?.id ?? 'unknown'}]`);
      errors.push(...res.errors);
    }
  }
  return { valid: errors.length === 0, errors };
}

export function assertValidCapabilityEntry(entry, label = 'capability') {
  const res = validateCapabilityEntry(entry, label);
  assert.equal(res.valid, true, `${label} failed capability validation:\n${res.errors.join('\n')}`);
  return res;
}

export function assertValidCapabilityRegistry(reg, label = 'registry/capabilities.json') {
  const res = validateCapabilityRegistry(reg, label);
  assert.equal(res.valid, true, `${label} failed capability registry validation:\n${res.errors.join('\n')}`);
  return res;
}

const EVAL_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);
const EVAL_CONTROL_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED', 'unavailable', 'not-run']);

export function validateEvalResultRecord(rec, label = 'eval-result') {
  const errors = [];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { valid: false, errors: [`${label}: must be an object`] };
  }
  for (const key of ['run_id', 'task_snapshot', 'framework_revision', 'artifact_identity']) {
    if (typeof rec[key] !== 'string' || rec[key].length === 0) {
      errors.push(`${label}: missing non-empty string "${key}"`);
    }
  }
  if (typeof rec.eval_id !== 'string' || !/^E(0[1-9]|[12][0-9]|3[0-3])$/.test(rec.eval_id)) {
    errors.push(`${label}: invalid eval_id ${JSON.stringify(rec.eval_id)}`);
  }
  if (!rec.host || typeof rec.host !== 'object' || typeof rec.host.name !== 'string' || !rec.host.name) {
    errors.push(`${label}: invalid host object`);
  }
  if (!(typeof rec.budget === 'string' && rec.budget.length > 0) && !(rec.budget && typeof rec.budget === 'object' && !Array.isArray(rec.budget))) {
    errors.push(`${label}: invalid budget`);
  }
  for (const arrKey of ['selected_capabilities', 'actor_execution_steps', 'observed_evidence', 'findings', 'failures']) {
    if (!Array.isArray(rec[arrKey])) {
      errors.push(`${label}: "${arrKey}" must be an array`);
    }
  }
  if (!EVAL_VERDICTS.has(rec.verdict)) {
    errors.push(`${label}: invalid verdict ${JSON.stringify(rec.verdict)}`);
  }
  if (!rec.controls || !EVAL_CONTROL_VERDICTS.has(rec.controls.positive) || !EVAL_CONTROL_VERDICTS.has(rec.controls.negative)) {
    errors.push(`${label}: invalid controls ${JSON.stringify(rec.controls)}`);
  }
  const m = rec.metrics;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    errors.push(`${label}: metrics must be an object`);
  } else {
    for (const k of ['tokens_in', 'tokens_out']) {
      if (Object.prototype.hasOwnProperty.call(m, k)) {
        const v = m[k];
        if (v !== 'unavailable' && !(Number.isInteger(v) && v > 0)) {
          errors.push(`${label}: metrics.${k} must be positive integer or "unavailable", got ${JSON.stringify(v)}`);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(m, 'cost_usd')) {
      const v = m.cost_usd;
      if (v !== 'unavailable' && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) {
        errors.push(`${label}: metrics.cost_usd must be positive number or "unavailable", got ${JSON.stringify(v)}`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(m, 'duration_ms')) {
      const v = m.duration_ms;
      if (v !== 'unavailable' && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
        errors.push(`${label}: metrics.duration_ms must be >= 0 or "unavailable", got ${JSON.stringify(v)}`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(m, 'retries')) {
      const v = m.retries;
      if (v !== 'unavailable' && !(Number.isInteger(v) && v >= 0)) {
        errors.push(`${label}: metrics.retries must be integer >= 0 or "unavailable", got ${JSON.stringify(v)}`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function assertValidEvalResultRecord(rec, label = 'eval-result') {
  const res = validateEvalResultRecord(rec, label);
  assert.equal(res.valid, true, `${label} failed eval-result validation:\n${res.errors.join('\n')}`);
  return res;
}

export function buildContractFixture(overrides = {}) {
  return {
    id: 'task-fixture-01',
    revision: 1,
    intent: 'Deliver deterministic CSV export with escaping preserved.',
    goal: 'Implement CSV escaping and verify on real CLI surface.',
    non_goals: ['Do not add database storage', 'Do not rewrite unrelated modules'],
    invariants: ['Existing CSV headers remain intact'],
    acceptance: ['Quotes and commas in fields are escaped per RFC 4180'],
    verification: {
      strategy: 'run fixture CLI with positive and negative inputs',
      driver: 'node verify/run-verify.mjs',
      independent_required: true,
    },
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs', 'verify/run-verify.mjs'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: {
      allow_write: true,
      allow_merge: false,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'worker-1',
    },
    budget: {
      max_retries: 2,
      stop_on_blocked: true,
    },
    owner: 'worker-1',
    requirements: ['REQ-1'],
    created_at: '2026-12-04T00:00:00Z',
    ...overrides,
  };
}

export function buildEvidenceReceiptFixture(overrides = {}) {
  const receipt = {
    contract_id: 'task-fixture-01',
    contract_revision: 1,
    artifact: {
      kind: 'git-commit',
      identity: '0123456789abcdef0123456789abcdef01234567',
    },
    verifier: {
      id: 'project-verifier',
      revision: '1.0.0',
    },
    scenario: 'csv-escaping-e2e',
    properties: ['rfc4180-escaping', 'exit-code-0'],
    environment: 'node >=20, windows',
    command: 'node verify/run-verify.mjs',
    exit_status: 0,
    expected: 'escaped output matches RFC 4180 oracle',
    observed: 'escaped output matched RFC 4180 oracle',
    artifacts: ['.stackpowers/runs/r1/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-1',
    timestamp: '2026-12-04T00:00:00Z',
    ...overrides,
  };
  if (!Object.prototype.hasOwnProperty.call(overrides, 'execution_witness')) {
    receipt.execution_witness = computeExecutionWitness(receipt);
  }
  return receipt;
}

export function buildCheckpointFixture(overrides = {}) {
  return {
    goal_intent: {
      goal: 'Implement CSV escaping and verify.',
      original_intent: 'Deliver deterministic CSV export with escaping preserved.',
      contract_id: 'task-fixture-01',
      contract_revision: 1,
    },
    non_goals_authority: {
      non_goals: ['Do not add database storage'],
      invariants: ['Existing CSV headers remain intact'],
      authority: 'implement-and-verify',
    },
    ownership: {
      owner: 'worker-1',
      branch: 'feat/csv-escape',
      worktree: null,
      artifact_identity: '0123456789abcdef0123456789abcdef01234567',
    },
    implementation_status: {
      implemented: ['src/csv.mjs'],
      not_implemented: ['verify/run-verify.mjs'],
      stage: 'implemented',
    },
    verified_state: {
      items: [
        {
          what: 'csv escaping',
          how: 'node verify/run-verify.mjs',
          revision: '0123456789abcdef0123456789abcdef01234567',
          evidence_pointer: '.stackpowers/runs/r1/receipt.json',
          verdict: 'PASS',
        },
      ],
    },
    decisions: [
      {
        decision: 'Use Node ESM with zero dependencies',
        rationale: 'Windows-safe deterministic execution',
      },
    ],
    rejected_hypotheses: [
      {
        hypothesis: 'Use naive comma split',
        attempt: 1,
        reason: 'Breaks on quoted fields containing commas',
      },
    ],
    open_blockers: {
      findings: [],
      blockers: [],
      waiting_events: [],
    },
    budget_next_step: {
      remaining_budget: '10 tool steps remaining',
      authorized_next_step: 'Run gate evaluation',
    },
    files_to_read: ['src/csv.mjs', '.stackpowers/contract.json'],
    ...overrides,
  };
}

export function buildTaskGraphFixture(overrides = {}) {
  return {
    graph_id: 'graph-fixture-01',
    contract_ref: '.stackpowers/contract.json',
    updated_at: '2026-12-04T00:00:00Z',
    nodes: [
      {
        id: 'task-1',
        title: 'Core parser slice',
        state: 'READY',
        owner: null,
        branch: 'feat/task-1',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
    ...overrides,
  };
}

export function buildCapabilitiesFixture(overrides = {}) {
  return {
    version: '0.1.0',
    capabilities: [
      {
        id: 'using-stackpowers',
        kind: 'meta',
        path: 'skills/using-stackpowers/SKILL.md',
        routes: ['feature', 'bug-fix'],
        rigor_min: 'direct',
        executor: 'adaptive',
        upstream_source: 'superpowers',
        upstream_decision: 'merge',
      },
    ],
    ...overrides,
  };
}

export function buildEvalResultFixture(overrides = {}) {
  return {
    run_id: 'eval-run-001',
    eval_id: 'E01',
    task_snapshot: '0123456789abcdef0123456789abcdef01234567',
    framework_revision: '0123456789abcdef0123456789abcdef01234567',
    host: {
      name: 'claude',
      version: '2.1.325',
      model: 'claude-sonnet',
      config: {},
    },
    budget: 'direct',
    selected_capabilities: ['using-stackpowers'],
    actor_execution_steps: [{ step: 1, action: 'route-preflight' }],
    artifact_identity: '0123456789abcdef0123456789abcdef01234567',
    observed_evidence: ['sp route-preflight exited 0'],
    findings: [],
    verdict: 'PASS',
    controls: {
      positive: 'PASS',
      negative: 'PASS',
    },
    metrics: {
      tokens_in: 'unavailable',
      tokens_out: 'unavailable',
      cost_usd: 'unavailable',
      duration_ms: 42,
      retries: 0,
    },
    failures: [],
    ...overrides,
  };
}
