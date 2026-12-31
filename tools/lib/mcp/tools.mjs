import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const DEFAULT_CLI_PATH = path.resolve(PLUGIN_ROOT, 'bin', 'sp.mjs');
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
export const SERVER_VERSION = (() => {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8')).version;
    return typeof v === 'string' && v.trim() ? v.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const strProp = (description) => ({ type: 'string', description });
const toolDef = (name, description, properties, annotations = {}) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, additionalProperties: false },
  annotations: {
    readOnlyHint: Boolean(annotations.readOnlyHint),
    destructiveHint: Boolean(annotations.destructiveHint),
    idempotentHint: Boolean(annotations.idempotentHint),
  },
});

export const MCP_TOOLS = Object.freeze([
  toolDef('sp_init', 'Initialize .stackpowers/ in a repository, idempotently update .git/info/exclude for .stackpowers/runs/, and detect stacks.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
    dry_run: { type: 'boolean', description: 'Preview changes without mutating disk (default: false).' },
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_doctor', 'Run unified Stackpowers runtime, git, CLI, host capability, and plugin hook health diagnostics.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_contract_status', 'Read active .stackpowers/contract.json and run honest ketchup validated status against HEAD and receipts.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_verify_run', 'Run a real-product verification driver or declared surface(s) and produce 14-field receipt(s) with bounded log offloading.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    out_path: strProp('Output path for the 14-field evidence receipt JSON (single-driver mode).'),
    driver_path: strProp('Verification driver script path.'),
    surface: strProp('Declared verification surface id or "all" for claim-indexed multi-surface runs.'),
    feature_id: strProp('Feature ID from .stackpowers/feature-map.json to verify.'),
    actor: strProp('Actor recorded on the evidence receipt (default: verifier-runner).'),
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false }),
  toolDef('sp_scope_review', 'Audit repository diff against contract scope for Missing/Extra/Misunderstood findings and blast radius.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json).'),
    diff_base: strProp('Optional base git ref to diff against.'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_gate_evaluate', 'Evaluate acceptance gate against task contract, 14-field receipt or multi-surface receipt set, freshness, and diff weakening rules.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json).'),
    receipt_path: strProp('Evidence receipt JSON path (defaults to the latest receipt in .stackpowers/ or .stackpowers/runs/).'),
    receipts: strProp('Multi-surface receipt directory or comma-separated receipt paths.'),
    diff_base: strProp('Optional base git ref for diff scope and weakening checks.'),
    history_path: strProp('Optional JSON array of prior attempts for the E03 premise-loop check.'),
    approved_by: strProp('Optional human approver for an authorized gate change (E05).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_checkpoint_save', 'Save a validated 10-field handoff checkpoint bound to the active task and git state.', {
    repo_dir: strProp('Target repository directory.'),
    file_path: strProp('Checkpoint JSON path (defaults to .stackpowers/checkpoint.json inside repo_dir).'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    owner: strProp('Owner label recorded on the checkpoint.'),
    stage: strProp('Checkpoint stage name.'),
    next_step: strProp('Immediate next action for resuming sessions.'),
    dry_run: { type: 'boolean', description: 'Preview checkpoint without writing to disk (default: false).' },
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false }),
  toolDef('sp_checkpoint_reconcile', 'Reconcile a saved checkpoint against live git HEAD, dirty files, contract binding, and referenced artifacts.', {
    repo_dir: strProp('Target repository directory.'),
    file_path: strProp('Checkpoint JSON path (defaults to .stackpowers/checkpoint.json).'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    strict: { type: 'boolean', description: 'Treat warnings and missing referenced files as failures (default: false).' },
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_ketchup', 'Generate a concise (<100-word) validated status brief with One-Way Doors against live git HEAD and receipts.', {
    repo_dir: strProp('Target repository directory.'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
]);

export const TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));
export const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

export function validateToolArgs(tool, args) {
  const props = tool.inputSchema.properties || {};
  for (const [key, val] of Object.entries(args)) {
    if (!(key in props)) return `Unknown argument "${key}" for tool "${tool.name}"`;
    if (val === undefined) continue;
    if (props[key].type === 'string' && (typeof val !== 'string' || !val.trim())) return `Argument "${key}" must be a non-empty string`;
    if (props[key].type === 'boolean' && typeof val !== 'boolean') return `Argument "${key}" must be a boolean`;
  }
  return null;
}
