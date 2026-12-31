import fs from 'node:fs';
import path from 'node:path';
import { generateKetchupBrief } from '../ketchup.mjs';
import { resolveContractDriverOptions } from '../verifier/command-form.mjs';
import { runSurfaces } from '../verifier/surfaces.mjs';
import { runVerifierAsync } from '../verifier/execution.mjs';
import { matchesDeclaredVerificationDriver } from '../verifier/prepare.mjs';
import { reviewScope } from '../scope/review.mjs';
import { evaluateGate } from '../gate/evaluate.mjs';
import { evaluateGateReceipts, loadReceiptSet } from '../gate/surfaces.mjs';
import { reconcileCheckpoint } from '../checkpoint/reconcile.mjs';
import { saveCheckpoint } from '../checkpoint/store.mjs';
import { findLatestReceiptPath } from '../contract-root.mjs';
import { appendTraceEvent } from '../trace/ledger.mjs';
import {
  DEFAULT_PROTOCOL_VERSION,
  MCP_TOOLS,
  SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOL_MAP,
  isPlainObject,
  rpcError,
  validateToolArgs,
} from './tools.mjs';
import {
  confineMcpOutputPath,
  contractRootFor,
  defaultContractPath,
  denyReadOnlyContract,
  isPathInsideDir,
  loadJsonStrict,
  readOnlyDenial,
  resolveInRepo,
  resolveRepoDir,
  runDoctor,
  runInitRepo,
} from './repo-context.mjs';

function confineInRepo(rawPath, repoDir, toolName, label) {
  const resolved = resolveInRepo(repoDir, rawPath);
  if (!isPathInsideDir(resolved, repoDir)) {
    return {
      error: {
        payload: {
          ok: false,
          verdict: 'BLOCKED',
          code: 'E15',
          tool: toolName,
          error: `E15: ${label} must remain inside repository directory (${repoDir}): ${rawPath}`,
        },
        isError: true,
      },
    };
  }
  return { path: resolved };
}

function historyError(history) {
  if (!Array.isArray(history)) return 'history_path requires a JSON array of attempts';
  for (const [index, entry] of history.entries()) {
    if (typeof entry?.premise !== 'string' || !entry.premise.trim() ||
        (entry.gate !== undefined && (typeof entry.gate !== 'string' || !entry.gate.trim()))) {
      return `history[${index}] requires a non-empty premise and optional gate name`;
    }
    const probe = entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true;
    if (entry.premise_holds !== undefined) {
      if (!probe || typeof entry.premise_holds !== 'boolean') return `history[${index}] requires premise_holds to be a boolean on a premise test`;
      if (entry.verdict === undefined) continue;
      if (entry.verdict !== (entry.premise_holds ? 'PASS' : 'FAIL')) return `history[${index}] verdict conflicts with premise_holds`;
    }
    if (!['PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE'].includes(entry.verdict)) return `history[${index}] requires PASS, FAIL, BLOCKED or INCONCLUSIVE`;
  }
  return null;
}

export const TOOL_HANDLERS = {
  async sp_init(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    if (!args.dry_run) {
      const denied = readOnlyDenial(repo.repoDir, 'sp_init');
      if (denied) return denied;
    }
    const payload = runInitRepo({ repoDir: repo.repoDir, dryRun: Boolean(args.dry_run) });
    return { payload, isError: !payload.ok };
  },
  async sp_doctor(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const payload = runDoctor({ repoDir: repo.repoDir });
    return { payload, isError: !payload.ok };
  },
  async sp_contract_status(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const contractPath = defaultContractPath(repo.repoDir);
    let contract = null;
    let contractError = null;
    if (fs.existsSync(contractPath)) {
      const loaded = loadJsonStrict(contractPath, 'Contract file');
      if (loaded.ok && isPlainObject(loaded.data)) contract = loaded.data;
      else contractError = loaded.ok ? 'Contract JSON must be an object' : loaded.error;
    }
    const ketchup = generateKetchupBrief({ repoDir: repo.repoDir });
    return {
      payload: {
        ok: !contractError && Boolean(ketchup.ok),
        repo: repo.repoDir,
        contract_path: contractPath,
        has_contract: Boolean(contract),
        active: Boolean(contract) && contract.active !== false,
        ...(contractError ? { contract_error: contractError } : {}),
        contract: contract ? { id: contract.id ?? null, revision: contract.revision ?? null, intent: contract.intent ?? null, goal: contract.goal ?? null, endpoint: contract.endpoint ?? null, authority: contract.authority ?? null, scope: contract.scope ?? null, non_goals: contract.non_goals ?? [], acceptance: contract.acceptance ?? [], base_sha: contract.base_sha ?? null } : null,
        ketchup,
      },
      isError: Boolean(contractError || !ketchup.ok),
    };
  },
  async sp_verify_run(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const denied = readOnlyDenial(repo.repoDir, 'sp_verify_run');
    if (denied) return denied;
    let resolvedOutPath = null;
    if (args.out_path) {
      const confined = confineMcpOutputPath(args.out_path, repo.repoDir, 'sp_verify_run', 'out_path');
      if (confined.error) return confined.error;
      resolvedOutPath = confined.path;
    }
    let contract = null;
    let contractFilePath = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      let contractFile = defaultContract;
      if (args.contract_path) {
        const checked = confineInRepo(args.contract_path, repo.repoDir, 'sp_verify_run', 'contract_path');
        if (checked.error) return checked.error;
        contractFile = checked.path;
      }
      const loaded = loadJsonStrict(contractFile, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
      contractFilePath = contractFile;
      const contractDenied = denyReadOnlyContract(contract, 'sp_verify_run', contractFile);
      if (contractDenied) return contractDenied;
    }
    let featureMap = null;
    let featureMapPath = null;
    if (args.feature_id) {
      const defaultMap = path.join(contractRootFor(repo.repoDir), '.stackpowers', 'feature-map.json');
      if (fs.existsSync(defaultMap)) {
        const loadedMap = loadJsonStrict(defaultMap, 'Feature map');
        if (!loadedMap.ok) return { payload: loadedMap, isError: true };
        const matched = Array.isArray(loadedMap.data?.features) ? loadedMap.data.features.find((f) => f?.id === args.feature_id) : null;
        if (!matched) return { payload: { ok: false, verdict: 'BLOCKED', error: `Feature ID "${args.feature_id}" not found in ${defaultMap}` }, isError: true };
        featureMap = { ...loadedMap.data, features: [matched] };
        featureMapPath = defaultMap;
      } else if (!args.driver_path) {
        return { payload: { ok: false, verdict: 'BLOCKED', error: `Feature map not found at ${defaultMap} and no driver_path provided` }, isError: true };
      }
    }
    if (args.surface) {
      if (args.driver_path || args.out_path || args.feature_id) {
        return {
          payload: { ok: false, verdict: 'BLOCKED', error: 'Cannot combine surface with driver_path, out_path, or feature_id.' },
          isError: true,
        };
      }
      if (!contract) {
        return { payload: { ok: false, verdict: 'BLOCKED', code: 'E06_NO_CONTRACT', error: 'Multi-surface verification requires a contract with verification.surfaces.' }, isError: true };
      }
      const payload = runSurfaces({
        contract,
        surface: args.surface,
        repoDir: repo.repoDir,
        actor: args.actor || 'verifier-runner',
      });
      return { payload, isError: payload.exitCode === 2 };
    }
    const contractDriver =
      contract && typeof contract === 'object' && contract.active !== false && typeof contract?.verification?.driver === 'string' && contract.verification.driver.trim()
        ? contract.verification.driver.trim()
        : null;
    if (contractDriver && args.driver_path) {
      const driverMatchesDeclared = matchesDeclaredVerificationDriver({
        declaredDriver: contractDriver,
        driverPath: args.driver_path,
        baseResolveDir: repo.repoDir,
        resolvedRepo: repo.repoDir,
        contractPath: contractFilePath,
        featureMapPath,
      });
      if (!driverMatchesDeclared) {
        return {
          payload: {
            ok: false,
            verdict: 'BLOCKED',
            exitCode: 2,
            code: 'E33_DRIVER_OVERRIDE_FORBIDDEN',
            driver: args.driver_path,
            declared_driver: contractDriver,
            receipt_path: null,
            error: `E33_DRIVER_OVERRIDE_FORBIDDEN: driver_path "${args.driver_path}" cannot override active contract verification.driver "${contractDriver}".`,
          },
          isError: true,
        };
      }
    }
    const driverOpts = args.driver_path ? { driverPath: args.driver_path } : !featureMap ? resolveContractDriverOptions(contractDriver) : {};
    if (driverOpts.error) return { payload: { ok: false, verdict: 'BLOCKED', code: 'E06_UNRESOLVED_DRIVER', error: driverOpts.error }, isError: true };
    const payload = await runVerifierAsync({
      ...driverOpts,
      contract,
      contractPath: contractFilePath,
      featureMap,
      featureMapPath,
      repoDir: repo.repoDir,
      outPath: resolvedOutPath,
      actor: args.actor || 'verifier-runner',
      scenario: args.feature_id || null,
    });
    return { payload, isError: payload?.code === 'E33_DRIVER_OVERRIDE_FORBIDDEN' };
  },
  async sp_scope_review(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    let contractFile = defaultContractPath(repo.repoDir);
    if (args.contract_path) {
      const checked = confineInRepo(args.contract_path, repo.repoDir, 'sp_scope_review', 'contract_path');
      if (checked.error) return checked.error;
      contractFile = checked.path;
    }
    const loaded = loadJsonStrict(contractFile, 'Contract file');
    if (!loaded.ok) return { payload: loaded, isError: true };
    return { payload: reviewScope({ contract: loaded.data, repoDir: repo.repoDir, base: args.diff_base || null }), isError: false };
  },
  async sp_gate_evaluate(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const confine = (rawPath, label) => confineInRepo(rawPath, repo.repoDir, 'sp_gate_evaluate', label);
    let contractFile = defaultContractPath(repo.repoDir);
    if (args.contract_path) {
      const checked = confine(args.contract_path, 'contract_path');
      if (checked.error) return checked.error;
      contractFile = checked.path;
    }
    const c = loadJsonStrict(contractFile, 'Contract file');
    if (!c.ok) return { payload: c, isError: true };
    if (args.receipts) {
      const parts = args.receipts.split(',').map((p) => p.trim()).filter(Boolean);
      const resolvedParts = [];
      for (const part of parts) {
        const checked = confine(part, 'receipts');
        if (checked.error) return checked.error;
        resolvedParts.push(checked.path);
      }
      let receiptSet;
      try {
        receiptSet = loadReceiptSet(resolvedParts.join(','), repo.repoDir);
      } catch (err) {
        return { payload: { ok: false, verdict: 'BLOCKED', error: err?.message || String(err) }, isError: true };
      }
      let history = null;
      if (args.history_path) {
        const hCheck = confine(args.history_path, 'history_path');
        if (hCheck.error) return hCheck.error;
        const h = loadJsonStrict(hCheck.path, 'History file');
        if (!h.ok) return { payload: h, isError: true };
        const err = historyError(h.data);
        if (err) return { payload: { ok: false, verdict: 'BLOCKED', error: err }, isError: true };
        history = h.data;
      }
      const payload = evaluateGateReceipts({
        contract: c.data,
        receipts: receiptSet,
        repoDir: repo.repoDir,
        diffBase: args.diff_base || null,
        history,
        baseDir: repo.repoDir,
        gateChangeApprovedBy: args.approved_by || null,
      });
      return { payload, isError: false };
    }
    let receiptPath;
    if (args.receipt_path) {
      const checked = confine(args.receipt_path, 'receipt_path');
      if (checked.error) return checked.error;
      receiptPath = checked.path;
    } else {
      receiptPath = findLatestReceiptPath(repo.repoDir) || findLatestReceiptPath(contractRootFor(repo.repoDir));
    }
    if (!receiptPath) {
      return { payload: { ok: false, verdict: 'BLOCKED', error: `No receipt found under ${path.join(repo.repoDir, '.stackpowers')} or its runs/ directory; pass receipt_path` }, isError: true };
    }
    const r = loadJsonStrict(receiptPath, 'Receipt file');
    if (!r.ok) return { payload: r, isError: true };
    let history = null;
    if (args.history_path) {
      const hCheck = confine(args.history_path, 'history_path');
      if (hCheck.error) return hCheck.error;
      const h = loadJsonStrict(hCheck.path, 'History file');
      if (!h.ok) return { payload: h, isError: true };
      const err = historyError(h.data);
      if (err) return { payload: { ok: false, verdict: 'BLOCKED', error: err }, isError: true };
      history = h.data;
    }
    const payload = evaluateGate({
      contract: c.data,
      receipt: r.data,
      repoDir: repo.repoDir,
      diffBase: args.diff_base || null,
      history,
      baseDir: repo.repoDir,
      gateChangeApprovedBy: args.approved_by || null,
    });
    return { payload: { ...payload, receipt_path: receiptPath }, isError: false };
  },
  async sp_checkpoint_save(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    if (!args.dry_run) {
      const denied = readOnlyDenial(repo.repoDir, 'sp_checkpoint_save');
      if (denied) return denied;
    }
    let resolvedFile = null;
    if (args.file_path) {
      const confined = confineMcpOutputPath(args.file_path, repo.repoDir, 'sp_checkpoint_save', 'file_path', {
        dryRun: Boolean(args.dry_run),
      });
      if (confined.error) return confined.error;
      resolvedFile = confined.path;
    }
    let contract = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      let contractFile = defaultContract;
      if (args.contract_path) {
        const checked = confineInRepo(args.contract_path, repo.repoDir, 'sp_checkpoint_save', 'contract_path');
        if (checked.error) return checked.error;
        contractFile = checked.path;
      }
      const loaded = loadJsonStrict(contractFile, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
      if (!args.dry_run) {
        const contractDenied = denyReadOnlyContract(contract, 'sp_checkpoint_save', contractFile);
        if (contractDenied) return contractDenied;
      }
    }
    const payload = saveCheckpoint({
      filePath: resolvedFile,
      contract,
      repoDir: repo.repoDir,
      owner: args.owner || null,
      stage: args.stage || null,
      nextStep: args.next_step || null,
      dryRun: Boolean(args.dry_run),
    });
    return { payload, isError: !payload.ok };
  },
  async sp_checkpoint_reconcile(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    let contract = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      let contractFile = defaultContract;
      if (args.contract_path) {
        const checked = confineInRepo(args.contract_path, repo.repoDir, 'sp_checkpoint_reconcile', 'contract_path');
        if (checked.error) return checked.error;
        contractFile = checked.path;
      }
      const loaded = loadJsonStrict(contractFile, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
    }
    const payload = reconcileCheckpoint({
      filePath: args.file_path ? resolveInRepo(repo.repoDir, args.file_path) : null,
      repoDir: repo.repoDir,
      contract,
      baseDir: repo.repoDir,
      strict: Boolean(args.strict),
    });
    return { payload, isError: payload.exitCode === 2 };
  },
  async sp_ketchup(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const payload = generateKetchupBrief({ repoDir: repo.repoDir });
    return { payload, isError: !payload.ok };
  },
};

export async function handleMcpRequest(msg, ctx = {}) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
    return rpcError(isPlainObject(msg) && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
  }
  if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined) return null;

  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (params !== undefined && !isPlainObject(params)) return rpcError(id, -32602, 'Invalid params: initialize params must be an object');
    const reqVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
    return { jsonrpc: '2.0', id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stackpowers', version: SERVER_VERSION } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  if (method === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
      return rpcError(id, -32602, 'Invalid params: tools/call requires a non-empty string "name"');
    }
    const tool = TOOL_MAP.get(params.name);
    if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return rpcError(id, -32602, 'Invalid params: "arguments" must be an object');
    }
    const args = params.arguments || {};
    const argErr = validateToolArgs(tool, args);
    if (argErr) return rpcError(id, -32602, `Invalid params: ${argErr}`);
    try {
      const started = Date.now();
      const { payload, isError } = await TOOL_HANDLERS[params.name](args, ctx);
      const targetRepo = args.repo || ctx.defaultRepo || null;
      if (targetRepo) {
        appendTraceEvent(targetRepo, {
          host: 'mcp',
          event_type: 'mcp_tool',
          decision: isError ? 'FAIL' : 'PASS',
          reason_code: params.name,
          duration_ms: Date.now() - started,
        });
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: Boolean(isError) } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }], isError: true } };
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}
