import fs from 'node:fs';
import path from 'node:path';
import { validateBundle } from '../manifest/bundle.mjs';
import { routePreflight } from '../trigger/preflight.mjs';
import { checkFreshness } from '../evidence/freshness.mjs';
import { createReceipt, resolveContractOwners, validateReceipt } from '../evidence/receipt.mjs';
import { isReadOnlyContract } from '../authority.mjs';
import { closeContract, loadContract, reviseContract } from '../contract/lifecycle.mjs';
import { initContract } from '../contract/init.mjs';
import { hasValidIntentBinding } from '../contract/identity.mjs';
import { MCP_TOOLS } from '../mcp/tools.mjs';
import { runDoctor, runInitRepo } from '../mcp/repo-context.mjs';
import { startMcpServer } from '../mcp/server.mjs';
import { installGitHooks } from '../git-hooks.mjs';
import { scaffoldStarterDrivers } from '../init-detect.mjs';
import { checkStackpowersMigration } from '../migrate.mjs';
import { checkReadOnlyActiveContract, guardCliWritePath } from '../verifier/out-path.mjs';
import {
  CONTRACT_ENDPOINTS, DEFAULT_ROOT, ReportedUsageError, emit, emitCommandHelp, isPlainObject,
  parseBooleanFlag, parseIntFlag, readJsonFile, requireNonEmptyFlag, resolveOptionalRepoDir,
  resolveRepoRelativePath,
} from './helpers.mjs';

const READ_ONLY_ENDPOINTS = new Set(['explain', 'plan', 'review']);
const READ_ONLY_ROUTES = new Set(['investigation', 'review-only']);
const SELF_APPROVER_RE = /^(?:self|agent|assistant|bot|ai|auto|llm|claude|codex|agy|gemini|model|worker)$/i;

function parseRepeatablePathListFlag(flags, flagNames, jsonMode, cmdName) {
  const names = Array.isArray(flagNames) ? flagNames : [flagNames];
  const collected = [];
  let seenAny = false;
  for (const flagName of names) {
    const raw = flags[flagName];
    if (raw === undefined) continue;
    seenAny = true;
    const items = Array.isArray(raw) ? raw : [raw];
    if (items.some((v) => typeof v !== 'string' || !v.trim())) {
      emit({ ok: false, error: `${cmdName} --${flagName} requires a non-empty value` }, jsonMode, [
        `Error: --${flagName} requires a non-empty value`,
      ]);
      throw new ReportedUsageError();
    }
    for (const item of items) {
      for (const part of item.split(',')) {
        const clean = part.trim();
        if (clean && !collected.includes(clean)) collected.push(clean);
      }
    }
  }
  if (!seenAny) return null;
  if (collected.length === 0) {
    const label = names[0];
    emit({ ok: false, error: `${cmdName} --${label} requires a non-empty value` }, jsonMode, [
      `Error: --${label} requires a non-empty value`,
    ]);
    throw new ReportedUsageError();
  }
  return collected;
}

function reviseContractCommand(flags, jsonMode, dryRun) {
  const name = 'contract revise';
  const fail = (error) => {
    emit({ ok: false, exitCode: 2, error }, jsonMode, [`Error: ${error}`]);
    return 2;
  };
  const failSelfApproval = (actor, detail) => {
    const error = `E05_SELF_APPROVAL: ${detail}`;
    emit(
      { ok: false, exitCode: 1, code: 'E05_SELF_APPROVAL', approved_by: actor, error },
      jsonMode,
      [`Error: ${error}`],
    );
    return 1;
  };
  const repoDir = resolveOptionalRepoDir(flags, jsonMode, name) || process.cwd();
  const rawPath = requireNonEmptyFlag(flags, 'contract', jsonMode, name) || path.join(repoDir, '.stackpowers', 'contract.json');
  let contractPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoDir, rawPath);
  if (!fs.existsSync(contractPath) && !path.isAbsolute(rawPath)) {
    const fromCwd = path.resolve(rawPath);
    if (fs.existsSync(fromCwd)) contractPath = fromCwd;
  }
  const approvedBy =
    requireNonEmptyFlag(flags, 'approved-by', jsonMode, name) || requireNonEmptyFlag(flags, 'approve-by', jsonMode, name);
  if (!approvedBy) return fail('contract revise requires --approved-by <actor> (alias --approve-by)');
  if (SELF_APPROVER_RE.test(approvedBy)) {
    return failSelfApproval(
      approvedBy,
      `Self-approval forbidden for --approved-by "${approvedBy}"; contract revision requires an independent human approver`,
    );
  }
  if (!fs.existsSync(contractPath)) return fail(`Contract not found: ${contractPath}`);
  let existing;
  try {
    existing = loadContract(contractPath);
  } catch (err) {
    return fail(`Unreadable contract: ${err.message}`);
  }
  const contractOwners = resolveContractOwners(existing);
  if (contractOwners.some((o) => o.toLowerCase() === approvedBy.toLowerCase())) {
    return failSelfApproval(
      approvedBy,
      `Contract owner "${approvedBy}" cannot self-approve contract revision`,
    );
  }

  const updates = {};
  const changed = [];
  const goal = requireNonEmptyFlag(flags, 'goal', jsonMode, name);
  if (goal !== null) {
    updates.goal = goal;
    changed.push('goal');
  }
  const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, name);
  if (endpoint !== null) {
    if (!CONTRACT_ENDPOINTS.includes(endpoint)) return fail(`--endpoint must be one of ${CONTRACT_ENDPOINTS.join('|')}`);
    updates.endpoint = endpoint;
    changed.push('endpoint');
  }
  const driver = requireNonEmptyFlag(flags, 'driver', jsonMode, name);

  const authorityPatch = {};
  for (const key of ['write', 'merge', 'deploy']) {
    if (flags[`allow-${key}`] === undefined) continue;
    const value = parseBooleanFlag(flags[`allow-${key}`]);
    if (value === null) return fail(`--allow-${key} must be true or false`);
    authorityPatch[`allow_${key}`] = value;
  }

  const targetEndpoint = endpoint !== null ? endpoint : String(existing.endpoint || '').trim();
  const becomingWritable =
    isReadOnlyContract(existing) &&
    authorityPatch.allow_write !== false &&
    ((endpoint !== null && !READ_ONLY_ENDPOINTS.has(endpoint)) ||
      (authorityPatch.allow_write === true && !READ_ONLY_ENDPOINTS.has(targetEndpoint)));

  if (becomingWritable && isPlainObject(existing.authority) && existing.authority.allow_write !== true && !('allow_write' in authorityPatch)) {
    authorityPatch.allow_write = true;
  }
  if (Object.keys(authorityPatch).length > 0) {
    if (!isPlainObject(existing.authority)) return fail('A string authority cannot be revised by flag; rewrite it as an object first');
    updates.authority = { ...existing.authority, ...authorityPatch };
    changed.push(...Object.keys(authorityPatch).map((k) => `authority.${k}`));
  }

  if (becomingWritable && READ_ONLY_ROUTES.has(String(existing.route || '').trim())) {
    updates.route = 'feature';
    changed.push('route');
  }

  const scopePatch = {};
  const allowedPaths = parseRepeatablePathListFlag(flags, ['allowed-paths', 'allow-paths'], jsonMode, name);
  if (allowedPaths !== null) scopePatch.allowed_paths = allowedPaths;
  const deniedPaths = parseRepeatablePathListFlag(flags, 'denied-paths', jsonMode, name);
  if (deniedPaths !== null) scopePatch.denied_paths = deniedPaths;
  const pathKeys = Object.keys(scopePatch);
  if (pathKeys.length > 0 && !isPlainObject(existing.scope)) return fail('A string scope cannot be revised by flag; rewrite it as an object first');
  if (becomingWritable && isPlainObject(existing.scope)) {
    if (typeof existing.scope.rule === 'string' && /read-?only/i.test(existing.scope.rule)) {
      scopePatch.rule = 'authorized paths only';
    }
    if (existing.scope.forbidden_writes !== false) {
      scopePatch.forbidden_writes = false;
    }
  } else if ('allow_write' in authorityPatch && isPlainObject(existing.scope) && Object.hasOwn(existing.scope, 'forbidden_writes')) {
    scopePatch.forbidden_writes = !authorityPatch.allow_write;
  }
  if (Object.keys(scopePatch).length > 0) {
    updates.scope = { ...existing.scope, ...scopePatch };
    changed.push(...Object.keys(scopePatch).map((k) => `scope.${k}`));
  }

  const verificationPatch = {};
  if (becomingWritable && (existing.verification === undefined || isPlainObject(existing.verification))) {
    if (!existing.verification?.strategy || existing.verification.strategy === 'read-only-evidence') {
      verificationPatch.strategy = 'cli';
    }
  }
  if (driver !== null) {
    if (existing.verification !== undefined && !isPlainObject(existing.verification)) {
      return fail('A string verification cannot be revised by flag; rewrite it as an object first');
    }
    verificationPatch.driver = driver;
  }
  if (Object.keys(verificationPatch).length > 0) {
    updates.verification = { ...(isPlainObject(existing.verification) ? existing.verification : {}), ...verificationPatch };
    changed.push(...Object.keys(verificationPatch).map((k) => `verification.${k}`));
  }

  if (changed.length === 0) {
    return fail('contract revise needs a change: --goal, --endpoint, --allow-write, --allow-merge, --allow-deploy, --allowed-paths, --allow-paths, --denied-paths or --driver');
  }
  const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, name);
  const previousRevision = Number.isInteger(existing.revision) ? existing.revision : 1;
  updates.revision_history = [
    ...(Array.isArray(existing.revision_history) ? existing.revision_history : []),
    { revision: previousRevision + 1, approved_by: approvedBy, ...(reason ? { reason } : {}), changed, revised_at: new Date().toISOString() },
  ];
  const revised = reviseContract({ contract: existing, contractPath, updates, save: !dryRun });
  const res = {
    ok: true,
    exitCode: 0,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: contractPath } : { contract_file: contractPath }),
    previous_revision: previousRevision,
    revision: revised.revision,
    changed,
    approved_by: approvedBy,
    contract: revised,
  };
  emit(res, jsonMode, [
    `contract revise: id=${revised.id} revision=${previousRevision}->${revised.revision} changed=${changed.join(',')} approved_by=${approvedBy}${dryRun ? ' (dry-run)' : ` file=${contractPath}`}`,
  ]);
  return 0;
}

export async function handleCoreCommand({ cmd, sub, flags, jsonMode, dryRun, cliPath }) {
    if (cmd === 'init') {
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'init') || path.resolve(process.cwd());
      if (!dryRun) {
        const roGuard = checkReadOnlyActiveContract([repoDir], 'sp init');
        if (!roGuard.ok) {
          emit(roGuard, jsonMode, [`Error: ${roGuard.error}`]);
          return roGuard.exitCode;
        }
      }
      const res = runInitRepo({ repoDir, dryRun, cliPath: cliPath });
      if (!res.ok) {
        emit(res, jsonMode, [`Error: ${res.error}`]);
        return 2;
      }
      const starterDrivers = flags.detect ? scaffoldStarterDrivers({ repoDir, dryRun }) : [];
      const gitHooks = flags['git-hooks']
        ? installGitHooks({ repoDir, force: Boolean(flags.force), dryRun, cliPath: cliPath })
        : null;
      const payload = {
        ...res,
        ...(flags.detect ? { starter_drivers: starterDrivers } : {}),
        ...(gitHooks ? { git_hooks: gitHooks } : {}),
        ...(gitHooks && !gitHooks.ok ? { ok: false, error: gitHooks.error } : {}),
      };
      const spState = res.stackpowers_created ? 'created' : dryRun && !fs.existsSync(res.stackpowers_dir) ? 'would-create' : 'exists';
      emit(payload, jsonMode, [
        `init: ready=${payload.ok} repo=${res.repo}${dryRun ? ' (dry-run)' : ''}`,
        `  stackpowers_dir: ${res.stackpowers_dir} (${spState})`,
        `  gitignore: ${res.gitignore_status} (${res.gitignore_path})`,
        `  detected_stacks: ${res.detected_stacks.length > 0 ? res.detected_stacks.join(', ') : 'none'}${res.is_monorepo ? ' (monorepo)' : ''}`,
        ...(starterDrivers.length > 0 ? [`  starter_drivers: ${starterDrivers.map((d) => `${d.path}(${d.status})`).join(', ')}`] : []),
        ...(gitHooks ? [`  git_hooks: ${gitHooks.ok ? `${gitHooks.status} (${gitHooks.hook_path})` : gitHooks.error}`] : []),
        `  STACKPOWERS_CLI=${res.cli_path}`,
      ]);
      return gitHooks && !gitHooks.ok ? (gitHooks.exitCode ?? 1) : 0;
    }

    if (cmd === 'migrate') {
      if (!flags.check) {
        const err = { ok: false, exitCode: 2, error: 'Usage: sp migrate --check [--repo <dir>] [--json]' };
        emit(err, jsonMode, [err.error]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'migrate') || path.resolve(process.cwd());
      const res = checkStackpowersMigration({ repoDir });
      emit(res, jsonMode, [
        `migrate --check: ${res.ok ? 'CLEAN' : 'ISSUES'} (checked=${res.checked?.length ?? 0}, issues=${res.issues?.length ?? 0})`,
        ...(res.issues || []).map((i) => `  [${i.severity}] ${i.code} ${i.file}: ${i.message}`),
        ...(res.error ? [`Error: ${res.error}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'doctor') {
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'doctor') || path.resolve(process.cwd());
      const res = runDoctor({ repoDir, pluginRoot: DEFAULT_ROOT, cliPath: cliPath });
      if (!res.ok && res.error) {
        emit(res, jsonMode, [`Error: ${res.error}`]);
        return 2;
      }
      emit(res, jsonMode, [
        `doctor: ${res.ok ? 'HEALTHY' : 'UNHEALTHY'} (node=${res.node.version}, git=${res.git.available ? res.git.version : 'missing'}, hooks=${res.hooks.all_present_and_valid ? 'ok' : 'invalid'})`,
        `  cli_path: ${res.cli.path}`,
        `  repo: ${res.repo.path} (git=${res.repo.has_git}, .stackpowers=${res.repo.has_stackpowers_dir}, stacks=${res.repo.detected_stacks.join(',') || 'none'})`,
        `  hosts: claude=${res.hosts.claude.available} agy=${res.hosts.agy.available} codex=${res.hosts.codex.available} opencode=${res.hosts.opencode.status} cursor=${res.hosts.cursor.status}`,
        ...res.issues.map((i) => `  ISSUE: ${i}`),
        ...res.warnings.map((w) => `  WARN: ${w}`),
      ]);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'mcp') {
      if (sub) {
        emit({ ok: false, error: `Unknown mcp subcommand: ${sub}` }, jsonMode, [`Unknown mcp subcommand: ${sub}`]);
        return 2;
      }
      if (flags['list-tools']) {
        const payload = { ok: true, server: 'stackpowers', count: MCP_TOOLS.length, tools: MCP_TOOLS };
        emit(payload, jsonMode, [
          `mcp tools (${MCP_TOOLS.length}):`,
          ...MCP_TOOLS.map((t) => `  ${t.name}: ${t.description}`),
        ]);
        return 0;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'mcp') || path.resolve(process.cwd());
      await startMcpServer({ defaultRepoDir: repoDir, stdin: process.stdin, stdout: process.stdout });
      return 0;
    }

    if (cmd === 'validate') {
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'validate') || DEFAULT_ROOT;
      const strict = Boolean(flags.strict);
      const res = validateBundle({ rootDir, strict });
      emit(res, jsonMode, [
        `validate (${res.root}): ${res.valid ? 'PASS' : 'FAIL'} (errors=${res.errors.length}, warnings=${res.warnings.length}, skills=${res.skillsCount}, capabilities=${res.capabilitiesCount})`,
        ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ...res.warnings.map((w) => `  WARN  [${w.code}] ${w.message}`),
      ]);
      return res.valid ? 0 : 1;
    }

    if (cmd === 'route-preflight') {
      if (typeof flags.prompt !== 'string') {
        const hint = 'node bin/sp.mjs route-preflight --prompt "<task description>" --json';
        emit({ ok: false, error: 'route-preflight requires --prompt <text>', hint }, jsonMode, [
          'Error: --prompt <text> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'route-preflight') || DEFAULT_ROOT;
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'route-preflight') || process.cwd();
      const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'route-preflight');
      const res = routePreflight({ prompt: flags.prompt, repoDir, rootDir, host });
      emit(res, jsonMode, [
        `route-preflight: route=${res.route} rigor=${res.rigor} write_allowed=${res.write_allowed} endpoint=${res.endpoint} clarification_needed=${res.clarification_needed}`,
        ...res.ambiguity_reasons.map((r) => `  AMBIGUITY: ${r}`),
        ...res.notes.map((n) => `  NOTE: ${n}`),
      ]);
      return flags.prompt.trim() ? 0 : 2;
    }

    if (cmd === 'contract') {
      if (flags.help) return emitCommandHelp('contract', jsonMode);
      if (sub === 'revise') return reviseContractCommand(flags, jsonMode, dryRun);
      if (sub === 'close') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'contract close');
        const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'contract close');
        const receiptPath = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'contract close');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'contract close');
        const res = closeContract({
          repoDir,
          contractPath,
          receiptPath,
          reason,
          archive: Boolean(flags.archive),
          force: Boolean(flags.force),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `contract close: id=${res.contract.id} active=false${res.close_reason ? ` reason="${res.close_reason}"` : ''}${res.archive_file ? ` archive=${res.archive_file}` : ''}${res.dry_run ? ' (dry-run)' : ` file=${res.contract_file}`}`
            : `Error: ${res.error}`,
        ]);
        return res.exitCode;
      }
      if (!sub || sub !== 'init') {
        const hint = 'node bin/sp.mjs contract init --prompt "<task description>" --repo . --json';
        emit(
          { ok: false, error: `contract requires subcommand "init", "revise", or "close" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: contract requires subcommand "init", "revise", or "close"', `Hint: ${hint}`],
        );
        return 2;
      }
      if (typeof flags.prompt !== 'string') {
        const hint = 'node bin/sp.mjs contract init --prompt "<task description>" --repo . --json';
        emit({ ok: false, error: 'contract init requires --prompt <text>', hint }, jsonMode, [
          'Error: --prompt <text> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'contract init');
      const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'contract init');
      const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'contract init');
      const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'contract init') || 'worker-1';
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'contract init');
      const route = requireNonEmptyFlag(flags, 'route', jsonMode, 'contract init');
      const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, 'contract init');
      const allowPaths = parseRepeatablePathListFlag(flags, ['allow-paths', 'allowed-paths'], jsonMode, 'contract init');
      const deniedPaths = parseRepeatablePathListFlag(flags, 'denied-paths', jsonMode, 'contract init');
      const driver = requireNonEmptyFlag(flags, 'driver', jsonMode, 'contract init');
      const rigor = requireNonEmptyFlag(flags, 'rigor', jsonMode, 'contract init');
      const saveReadonly = Boolean(flags['save-readonly']);
      const treeEquivalence = parseBooleanFlag(flags['tree-equivalence'], false);
      if (treeEquivalence === null) {
        emit({ ok: false, exitCode: 2, saved: false, error: 'contract init --tree-equivalence must be true or false' }, jsonMode, [
          'Error: --tree-equivalence must be true or false',
        ]);
        return 2;
      }
      const res = initContract({
        prompt: flags.prompt,
        repoDir,
        host,
        id,
        owner,
        outPath,
        dryRun,
        route,
        endpoint,
        allowPaths,
        deniedPaths,
        driver,
        rigor,
        saveReadonly,
        treeEquivalence,
      });
      emit(res, jsonMode, [
        res.ok
          ? `contract init: id=${res.contract.id} route=${res.route} rigor=${res.rigor} endpoint=${res.contract.endpoint} write_allowed=${res.contract.authority.allow_write} saved=${res.saved} duration=${res.duration_ms}ms${res.contract_file ? ` file=${res.contract_file}` : ''}`
          : `Error: ${res.error}`,
        ...(res.hint ? [`Hint: ${res.hint}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'evidence') {
      if (sub === 'create') {
        const requiredFlags = ['contract-id', 'verifier-id', 'scenario', 'command', 'expected', 'observed', 'verdict', 'actor'];
        const missing = requiredFlags.filter((k) => typeof flags[k] !== 'string' || !flags[k].trim());
        if (missing.length > 0 || flags['exit-status'] === undefined) {
          const msg = `Missing required flags for evidence create: ${[...missing, ...(flags['exit-status'] === undefined ? ['exit-status'] : [])].join(', ')}`;
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'evidence create');
        const repoDir = typeof flags.repo === 'string' ? flags.repo : null;
        const contractPath = contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null;
        const contract = contractPath ? readJsonFile(contractPath, repoDir) : null;
        const contractRevision = contractPath
          ? parseIntFlag(flags, 'contract-revision', jsonMode, 'evidence create', { min: 1 }) ?? contract?.revision
          : (flags['contract-revision'] ? Number(flags['contract-revision']) : 1);
        if (contractPath && (contract?.id !== flags['contract-id'] ||
            !Number.isSafeInteger(contractRevision) || contractRevision < 1 || contract.revision !== contractRevision ||
            typeof contract.intent !== 'string' || !contract.intent.trim() || !hasValidIntentBinding(contract))) {
          const msg = 'evidence create requires a matching contract ID, revision and valid intent binding';
          emit({ ok: false, error: msg }, jsonMode, ['Error: ' + msg]);
          return 2;
        }
        const exitNum = Number(flags['exit-status']);
        const receipt = createReceipt({
          contractId: flags['contract-id'],
          contractRevision,
          contractIntentDigest: contract?.intent_digest,
          artifactKind: typeof flags['artifact-kind'] === 'string' ? flags['artifact-kind'] : 'git-commit',
          artifactIdentity: typeof flags['artifact-identity'] === 'string' ? flags['artifact-identity'] : null,
          repoDir,
          verifierId: flags['verifier-id'],
          verifierRevision: typeof flags['verifier-revision'] === 'string' ? flags['verifier-revision'] : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          scenario: flags.scenario,
          properties: typeof flags.properties === 'string' ? flags.properties.split(',').map((s) => s.trim()).filter(Boolean) : ['functional-correctness'],
          environment: typeof flags.environment === 'string' ? flags.environment : `${process.platform} node ${process.version}`,
          command: flags.command,
          exitStatus: Number.isNaN(exitNum) ? String(flags['exit-status']) : exitNum,
          expected: flags.expected,
          observed: flags.observed,
          artifacts: typeof flags.artifacts === 'string' ? flags.artifacts.split(',').map((s) => s.trim()).filter(Boolean) : [],
          verdict: flags.verdict,
          actor: flags.actor,
        });

        const baseDir = typeof flags['base-dir'] === 'string' ? path.resolve(flags['base-dir']) : (typeof flags.repo === 'string' ? path.resolve(flags.repo) : process.cwd());
        const validation = validateReceipt(receipt, { baseDir });

        let outAbs = null;
        if (typeof flags.out === 'string') {
          outAbs = path.resolve(flags.out);
          if (!dryRun) {
            const outGuard = guardCliWritePath(outAbs, {
              repoDir,
              contractPath,
              toolName: 'sp evidence create',
            });
            if (!outGuard.ok) {
              emit(outGuard, jsonMode, [`Error: ${outGuard.error}`]);
              return outGuard.exitCode;
            }
            fs.mkdirSync(path.dirname(outAbs), { recursive: true });
            fs.writeFileSync(outAbs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
          }
        }

        const outPayload = {
          valid: validation.valid,
          ...(dryRun ? { dry_run: true, would_write: outAbs } : {}),
          receipt,
          errors: validation.errors,
        };
        emit(outPayload, jsonMode, [
          `evidence create: valid=${validation.valid} verdict=${receipt.verdict}${typeof flags.out === 'string' ? ` out=${flags.out}` : ''}`,
          ...validation.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return validation.valid ? 0 : 1;
      }

      if (sub === 'validate') {
        if (typeof flags.receipt !== 'string' || !flags.receipt.trim()) {
          emit({ ok: false, error: 'evidence validate requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          return 2;
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'evidence validate');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'evidence validate');
        const resolveBase = repoDir || (baseDirArg ? path.resolve(baseDirArg) : null);
        const receiptPath = resolveRepoRelativePath(flags.receipt.trim(), resolveBase);
        const receipt = readJsonFile(receiptPath, resolveBase);
        const baseDir = baseDirArg ? path.resolve(baseDirArg) : (repoDir || path.dirname(receiptPath));
        const res = validateReceipt(receipt, { baseDir });
        emit(res, jsonMode, [
          `evidence validate: valid=${res.valid} verdict=${res.verdict} pass_eligible=${res.pass_eligible}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.valid ? 0 : 1;
      }

      if (sub === 'check-freshness') {
        if (typeof flags.receipt !== 'string' || !flags.receipt.trim()) {
          emit({ ok: false, error: 'evidence check-freshness requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          return 2;
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'evidence check-freshness');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'evidence check-freshness');
        const verifierBaseDir = baseDirArg ? path.resolve(baseDirArg) : null;
        const resolveBase = repoDir || verifierBaseDir;
        const receiptPath = resolveRepoRelativePath(flags.receipt.trim(), resolveBase);
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'evidence check-freshness');
        const contractPath = contractArg ? resolveRepoRelativePath(contractArg, resolveBase) : null;
        const receipt = readJsonFile(receiptPath, resolveBase);
        const contract = contractPath ? readJsonFile(contractPath, resolveBase) : null;
        const res = checkFreshness({
          receipt,
          contract,
          repoDir,
          verifierBaseDir,
          headSha: typeof flags.head === 'string' ? flags.head : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          verifierRevision: typeof flags['verifier-rev'] === 'string' ? flags['verifier-rev'] : null,
        });
        emit(res, jsonMode, [
          `evidence check-freshness: fresh=${res.fresh} justified=${res.justified}`,
          ...res.mismatches.map((m) => `  MISMATCH [${m.field}] ${m.message}`),
        ]);
        return res.fresh ? 0 : 1;
      }

      emit({ ok: false, error: `Unknown evidence subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown evidence subcommand: ${sub || '(none)'}`]);
      return 2;
    }

  return undefined;
}
