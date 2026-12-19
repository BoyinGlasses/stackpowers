import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadSchemaMeta(filename) {
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'schemas', filename), 'utf8'));
  return {
    keys: new Set(['$schema', ...Object.keys(schema.properties || {})]),
    required: Array.isArray(schema.required) ? schema.required : [],
  };
}

const SCHEMA_META = {
  contract: loadSchemaMeta('contract.schema.json'),
  receipt: loadSchemaMeta('evidence-receipt.schema.json'),
  graph: loadSchemaMeta('task-graph.schema.json'),
  checkpoint: loadSchemaMeta('checkpoint.schema.json'),
};

function inspectObject(filePath, kind, meta, issues) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    issues.push({ file: filePath, kind, severity: 'error', code: 'INVALID_JSON', message: err.message });
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    issues.push({ file: filePath, kind, severity: 'error', code: 'NOT_OBJECT', message: `${kind} must be a JSON object` });
    return null;
  }
  const unknown = Object.keys(parsed).filter((k) => !meta.keys.has(k));
  if (unknown.length > 0) {
    issues.push({
      file: filePath,
      kind,
      severity: 'warn',
      code: 'UNKNOWN_FIELDS',
      message: `Unknown ${kind} field(s): ${unknown.join(', ')}`,
      fields: unknown,
    });
  }
  if (kind === 'contract') {
    if (parsed.revision !== undefined && (!Number.isInteger(parsed.revision) || parsed.revision < 1)) {
      issues.push({ file: filePath, kind, severity: 'error', code: 'INVALID_REVISION', message: 'contract.revision must be a positive integer' });
    }
    if (!parsed.base_sha) {
      issues.push({ file: filePath, kind, severity: 'warn', code: 'MISSING_BASE_SHA', message: 'contract.base_sha is absent (pre-0.3.11 contract); multi-commit scope-diff falls back to HEAD~1' });
    }
    if (typeof parsed.authority === 'string') {
      issues.push({ file: filePath, kind, severity: 'warn', code: 'LEGACY_STRING_AUTHORITY', message: 'contract.authority uses legacy string form; consider object form { allow_write, allow_merge, allow_deploy }' });
    }
  }
  if (kind === 'receipt') {
    if (!parsed.contract_intent_digest) {
      issues.push({ file: filePath, kind, severity: 'warn', code: 'LEGACY_RECEIPT_NO_INTENT_DIGEST', message: 'receipt omits contract_intent_digest; re-verify under current contract revision before acceptance' });
    }
  }
  if (kind === 'graph') {
    if (parsed.version !== undefined && String(parsed.version).startsWith('0.')) {
      issues.push({ file: filePath, kind, severity: 'warn', code: 'LEGACY_GRAPH_VERSION', message: `task-graph version "${parsed.version}" predates v1 schema freeze` });
    }
  }
  if (kind === 'checkpoint') {
    const missing = meta.required.filter((k) => !(k in parsed));
    if (missing.length > 0) {
      issues.push({ file: filePath, kind, severity: 'error', code: 'MISSING_CHECKPOINT_FIELDS', message: `checkpoint missing required field(s): ${missing.join(', ')}` });
    }
  }
  return parsed;
}

export function checkStackpowersMigration({ repoDir = process.cwd() } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  const spDir = path.join(absRepo, '.stackpowers');
  if (!fs.existsSync(spDir)) {
    return { ok: true, exitCode: 0, repo: absRepo, stackpowers_exists: false, checked: [], issues: [] };
  }
  const checked = [];
  const issues = [];
  const checkIfPresent = (rel, kind) => {
    const abs = path.join(absRepo, rel);
    if (!fs.existsSync(abs)) return;
    checked.push({ path: rel, kind });
    inspectObject(abs, kind, SCHEMA_META[kind], issues);
  };
  checkIfPresent('.stackpowers/contract.json', 'contract');
  checkIfPresent('.stackpowers/task-graph.json', 'graph');
  checkIfPresent('.stackpowers/checkpoint.json', 'checkpoint');
  checkIfPresent('.stackpowers/receipt.json', 'receipt');

  const runsDir = path.join(spDir, 'runs');
  const walkReceipts = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== 'blobs') walkReceipts(full);
      else if (ent.isFile() && /(?:receipt|evidence).*\.json$/i.test(ent.name)) {
        const rel = path.relative(absRepo, full).replace(/\\/g, '/');
        checked.push({ path: rel, kind: 'receipt' });
        inspectObject(full, 'receipt', SCHEMA_META.receipt, issues);
      }
    }
  };
  walkReceipts(runsDir);

  return {
    ok: issues.length === 0,
    exitCode: issues.length === 0 ? 0 : 1,
    repo: absRepo,
    stackpowers_exists: true,
    checked,
    issues,
  };
}
