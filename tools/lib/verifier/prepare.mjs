import fs from 'node:fs';
import path from 'node:path';
import { hasValidIntentBinding } from '../contract/identity.mjs';
import { resolveRuntimeInvocation } from '../fault-probe/runtime.mjs';
import {
  commandFormDriver,
  featureDriver,
  parseSafeCommandForm,
  posixDriverPath,
  resolveContractDriverOptions,
  resolvePolyglotInvocation,
} from './command-form.mjs';
import { persistBlockedReceipt } from './finalize.mjs';
import {
  canonicalizeTargetPath,
  inferRepoRoot,
  isWithinDir,
  normalizePathKey,
  readableControl,
  resolvePathAgainst,
  validateVerifierOutPath,
} from './out-path.mjs';

import {
  buildMissingDriverBlockedReturn,
  checkRuntimeOverrideConflict,
  isDeclaredDoctorPath,
  isReadableRegularFile,
  matchesDeclaredVerificationDriver,
} from './driver-match.mjs';

export { matchesDeclaredVerificationDriver };

const SCRUB_ENV_KEY_RE = /^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|GEMINI_API_KEY$|GOOGLE_API_KEY$|DATABASE_URL$|NPM_TOKEN$|NODE_AUTH_TOKEN$|.*_SECRET$|.*_API_KEY$|.*_TOKEN$|.*_PASSWORD$|.*_PASSWD$|.*_PRIVATE_KEY$)/i;

export function buildScrubbedEnv(extraEnv = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SCRUB_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...extraEnv };
}

export function prepareVerifierExecution({
  driverPath = null,
  verifySpec = null,
  runtime = null,
  preArgs: inputPreArgs = [],
  driverArgs = [],
  doctorPath = null,
  cleanupPath = null,
  negativeControlPath = null,
  contract = null,
  contractPath = null,
  featureMap = null,
  featureMapPath = null,
  repoDir = null,
  outPath = null,
  actor = 'verifier-runner',
  scenario = null,
  timeoutMs = 30000,
  dryRun = false,
  scrubEnv = false,
  surface = null,
  extraEnv = null,
} = {}) {
  if (!hasValidIntentBinding(contract)) {
    return {
      earlyReturn: { ok: false, verdict: 'BLOCKED', exitCode: 2, error: 'Contract intent does not match its declared digest.' },
    };
  }
  const explicitRepo = repoDir ? path.resolve(repoDir) : null;
  if (explicitRepo && (!fs.existsSync(explicitRepo) || !fs.statSync(explicitRepo).isDirectory())) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Repository directory does not exist: ${repoDir}`,
      },
    };
  }

  let inferredRepo = null;
  let inferredSource = null;
  if (!explicitRepo) {
    if (typeof contractPath === 'string' && contractPath.trim()) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(contractPath.trim())));
      inferredSource = 'contract';
    } else if (typeof featureMapPath === 'string' && featureMapPath.trim()) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(featureMapPath.trim())));
      inferredSource = 'feature-map';
    } else if (typeof driverPath === 'string' && driverPath.trim() && path.isAbsolute(driverPath.trim())) {
      inferredRepo = inferRepoRoot(path.dirname(path.resolve(driverPath.trim())));
      inferredSource = 'driver';
    } else {
      inferredRepo = inferRepoRoot(process.cwd());
      inferredSource = 'cwd';
    }
  }
  let resolvedRepo = explicitRepo || inferredRepo;

  const baseResolveDir =
    explicitRepo ||
    (inferredSource === 'contract' && inferredRepo ? inferredRepo : process.cwd());
  const explicitRuntime = typeof runtime === 'string' && runtime.trim() ? runtime.trim() : null;
  const conflictImplied = checkRuntimeOverrideConflict({ contract, surface, explicitRuntime });
  if (conflictImplied) {
    const drv = (typeof driverPath === 'string' && driverPath.trim() ? driverPath.trim() : null) || surface?.driver || contract?.verification?.driver || null;
    return {
      earlyReturn: {
        ok: false, verdict: 'BLOCKED', exitCode: 2, phase: 'preflight',
        code: 'E33_RUNTIME_OVERRIDE_FORBIDDEN', runtime: explicitRuntime, driver: drv, receipt_path: null,
        error: `E33_RUNTIME_OVERRIDE_FORBIDDEN: Explicit --runtime "${explicitRuntime}" conflicts with declared verification driver runtime "${conflictImplied}".`,
      },
    };
  }
  let preArgs = Array.isArray(inputPreArgs) ? inputPreArgs.map(String) : [];
  const declaredContractDriver =
    !surface &&
    contract &&
    typeof contract === 'object' &&
    contract.active !== false &&
    typeof contract?.verification?.driver === 'string' &&
    contract.verification.driver.trim()
      ? contract.verification.driver.trim()
      : null;
  const hasExplicitDriverInput = Boolean(
    (typeof driverPath === 'string' && driverPath.trim()) ||
    (verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim()),
  );
  const declaredDriverForCheck =
    (surface && typeof surface.driver === 'string' && surface.driver.trim() ? surface.driver.trim() : null) ||
    declaredContractDriver;
  if (!hasExplicitDriverInput && featureMap === null && !featureMapPath && declaredDriverForCheck) {
    const defaultCandidate = resolvePathAgainst(baseResolveDir, declaredDriverForCheck);
    const defaultIsFile = isReadableRegularFile(defaultCandidate);
    const defaultOpts = defaultIsFile ? { driverPath: declaredDriverForCheck } : resolveContractDriverOptions(declaredDriverForCheck);
    if (!defaultOpts.error) {
      if (defaultOpts.driverPath) {
        driverPath = defaultOpts.driverPath;
        if (defaultOpts.runtime && !runtime) runtime = defaultOpts.runtime;
        if (Array.isArray(defaultOpts.driverArgs) && defaultOpts.driverArgs.length) {
          driverArgs = [...defaultOpts.driverArgs, ...(Array.isArray(driverArgs) ? driverArgs : [])];
        }
      } else if (defaultOpts.verifySpec) {
        verifySpec = defaultOpts.verifySpec;
      }
    }
  }
  const driverCandidateFile = typeof driverPath === 'string' && driverPath.trim() ? resolvePathAgainst(baseResolveDir, driverPath) : null;
  const driverIsExistingFile = isReadableRegularFile(driverCandidateFile);
  const commandForm = commandFormDriver({ verifySpec, driverPath, driverIsExistingFile, featureMap, featureMapPath, contract });
  if (commandForm?.blocked) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: commandForm.code,
        driver: typeof driverPath === 'string' && driverPath.trim() ? driverPath.trim() : contract?.verification?.driver || null,
        receipt_path: null,
        error: commandForm.error,
      },
    };
  }
  if (declaredContractDriver && hasExplicitDriverInput) {
    const matchesDeclared = matchesDeclaredVerificationDriver({
      declaredDriver: declaredContractDriver,
      driverPath,
      verifySpec,
      runtime: explicitRuntime,
      preArgs,
      driverArgs,
      baseResolveDir,
      resolvedRepo,
      contractPath,
      featureMapPath,
    });
    if (!matchesDeclared) {
      const requestedLabel =
        (typeof driverPath === 'string' && driverPath.trim()) ||
        [verifySpec?.command, ...(Array.isArray(verifySpec?.args) ? verifySpec.args : [])].filter(Boolean).join(' ') ||
        null;
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          phase: 'preflight',
          code: 'E33_DRIVER_OVERRIDE_FORBIDDEN',
          driver: requestedLabel,
          declared_driver: declaredContractDriver,
          receipt_path: null,
          error: `E33_DRIVER_OVERRIDE_FORBIDDEN: Explicit driver "${requestedLabel}" cannot override active contract verification.driver "${declaredContractDriver}".`,
        },
      };
    }
  }
  let polyglotCommand = null;
  if (commandForm?.kind === 'node-script') {
    const commandScript = resolvePathAgainst(baseResolveDir, commandForm.script);
    if (commandScript && (!runtime || runtime === 'node') && isReadableRegularFile(commandScript)) {
      verifySpec = null;
      driverPath = commandForm.script;
      runtime = 'node';
      preArgs = [...commandForm.preArgs, ...preArgs];
      driverArgs = [...commandForm.args, ...(Array.isArray(driverArgs) ? driverArgs : [])];
    } else if ((!runtime || runtime === 'node') && ((typeof driverPath === 'string' && /\s/.test(driverPath.trim())) || declaredDriverForCheck)) {
      const surfaceFeatureIds = surface && Array.isArray(surface.properties)
        ? surface.properties.filter((id) => typeof id === 'string' && id.trim())
        : [];
      return buildMissingDriverBlockedReturn({
        missingDriverArg: commandForm.script,
        absMissingDriver: commandScript,
        missingPreArgs: [...commandForm.preArgs, ...preArgs],
        missingExtraArgs: [...commandForm.args, ...(Array.isArray(driverArgs) ? driverArgs : [])],
        missingRuntime: 'node',
        declaredDriverForCheck,
        contract,
        contractPath,
        surface,
        featureIds: surfaceFeatureIds,
        actor,
        scenario,
        outPath,
        dryRun,
        explicitRepo,
        resolvedRepo,
        inferredSource,
        baseResolveDir,
        featureMapPath,
      });
    }
  } else if (commandForm?.kind === 'polyglot') {
    polyglotCommand = commandForm;
    verifySpec = { command: commandForm.command, args: commandForm.args };
    driverPath = null;
  }
  const hasVerifySpec = Boolean(verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim());
  const features = Array.isArray(featureMap?.features) ? featureMap.features : [];
  const featureIds = (surface ? surface.properties : features.map((f) => f?.id))
    .filter((id) => typeof id === 'string' && id.trim());
  const specs = features.map(featureDriver);
  const mapSpec = specs[0];
  const explicit = resolvePathAgainst(baseResolveDir, driverPath);
  let mapRoot = baseResolveDir;
  if (featureMap !== null || featureMapPath) {
    if (!resolvedRepo && featureMapPath) {
      const dir = path.dirname(path.resolve(featureMapPath));
      mapRoot = path.basename(dir) === '.stackpowers' ? path.dirname(dir) : dir;
    }
    const mapped = resolvePathAgainst(mapRoot, mapSpec?.driverPath);
    const matchesDriver = !explicit || normalizePathKey(explicit) === normalizePathKey(mapped);
    if (!mapSpec || new Set(featureIds).size !== features.length || new Set(specs.map((s) => JSON.stringify(s))).size !== 1 ||
        hasVerifySpec || !matchesDriver || (runtime && mapSpec.runtime && runtime !== mapSpec.runtime) || preArgs.length || driverArgs?.length) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E06_UNRESOLVED_DRIVER',
          error: 'Feature map requires one unambiguous driver invocation; verify distinct mappings separately.',
          uncovered_features: featureIds,
        },
      };
    }
    if (declaredContractDriver && !hasExplicitDriverInput) {
      const mapMatchesDeclared = matchesDeclaredVerificationDriver({
        declaredDriver: declaredContractDriver,
        driverPath: mapSpec.driverPath,
        runtime: mapSpec.runtime || explicitRuntime,
        preArgs,
        driverArgs: [...(mapSpec.extraArgs || []), ...(Array.isArray(driverArgs) ? driverArgs : [])],
        baseResolveDir,
        resolvedRepo,
        contractPath,
        featureMapPath,
        actualBaseDir: mapRoot,
        checkArgs: false,
      });
      if (!mapMatchesDeclared) {
        return {
          earlyReturn: {
            ok: false,
            verdict: 'BLOCKED',
            exitCode: 2,
            phase: 'preflight',
            code: 'E33_DRIVER_OVERRIDE_FORBIDDEN',
            driver: mapSpec.driverPath,
            declared_driver: declaredContractDriver,
            receipt_path: null,
            error: `E33_DRIVER_OVERRIDE_FORBIDDEN: Feature map driver "${mapSpec.driverPath}" cannot override active contract verification.driver "${declaredContractDriver}".`,
          },
        };
      }
    }
  }
  const effectiveDriverArg = hasVerifySpec
    ? verifySpec.command.trim()
    : (typeof driverPath === 'string' && driverPath.trim() ? posixDriverPath(driverPath.trim()) : null) ||
      mapSpec?.driverPath ||
      null;
  const effectiveRuntime = hasVerifySpec ? 'verify-spec' : runtime || mapSpec?.runtime || null;
  const baseExtraArgs = hasVerifySpec
    ? [...(Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : []), ...(Array.isArray(driverArgs) ? driverArgs : [])]
    : [
        ...(mapSpec?.extraArgs || []),
        ...(Array.isArray(driverArgs) ? driverArgs : []),
      ];

  if (!effectiveDriverArg) {
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: 'Missing required --driver <path>',
      },
    };
  }

  let absDriver = null;
  if (!hasVerifySpec) {
    absDriver = explicit || resolvePathAgainst(mapRoot, effectiveDriverArg);
    if (effectiveRuntime !== 'cargo' && !isReadableRegularFile(absDriver)) {
      return buildMissingDriverBlockedReturn({
        missingDriverArg: effectiveDriverArg,
        absMissingDriver: absDriver,
        missingPreArgs: preArgs,
        missingExtraArgs: baseExtraArgs,
        missingRuntime: effectiveRuntime,
        declaredDriverForCheck,
        contract,
        contractPath,
        surface,
        featureIds,
        actor,
        scenario,
        outPath,
        dryRun,
        explicitRepo,
        resolvedRepo,
        inferredSource,
        baseResolveDir,
        featureMapPath,
        actualBaseDir: mapRoot,
      });
    }
  } else {
    const cmdBase = path.basename(effectiveDriverArg).toLowerCase();
    if (/^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/.test(cmdBase)) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E15_SHELL_VERIFIER_FORBIDDEN',
          driver: effectiveDriverArg,
          error: `verifySpec.command forbids raw shell interpreter "${effectiveDriverArg}"; specify direct executable + args[]`,
        },
      };
    }
  }

  let absNeg = null;
  if (negativeControlPath !== null && negativeControlPath !== undefined) {
    if (typeof negativeControlPath !== 'string' || !negativeControlPath.trim()) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: effectiveDriverArg,
          negative_control_caught: false,
          error: 'Invalid empty --negative-control path',
        },
      };
    }
    absNeg = readableControl(resolvePathAgainst(baseResolveDir, negativeControlPath), resolvedRepo);
    if (!absNeg) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          driver: effectiveDriverArg,
          negative_control: negativeControlPath,
          negative_control_caught: false,
          error: `Negative control file not found or unreadable within scope: ${negativeControlPath}`,
        },
      };
    }
  }

  let absDoctor = null;
  let doctorUndeclared = false;
  if (doctorPath) {
    absDoctor = resolvePathAgainst(baseResolveDir, doctorPath);
    doctorUndeclared = !isDeclaredDoctorPath({ contract, surface, absDoctor, baseResolveDir, resolvedRepo });
    if (!absDoctor || !fs.existsSync(absDoctor) || !fs.statSync(absDoctor).isFile()) {
      if (doctorUndeclared) {
        return {
          earlyReturn: {
            ok: false, verdict: 'BLOCKED', exitCode: 2, phase: 'doctor',
            code: 'E33_UNDECLARED_DOCTOR', driver: effectiveDriverArg, doctor: doctorPath, receipt_path: null,
            error: `E33_UNDECLARED_DOCTOR: Undeclared --doctor "${doctorPath}" cannot produce a BLOCKED receipt for active contract "${contract?.id || 'current'}".`,
          },
        };
      }
      const error = `Doctor file not found: ${doctorPath}`;
      const effectiveRepo =
        !explicitRepo && resolvedRepo && !hasVerifySpec && absDriver && inferredSource === 'cwd' && !isWithinDir(absDriver, resolvedRepo)
          ? null
          : resolvedRepo;
      const persisted = !dryRun && outPath
        ? persistBlockedReceipt({
            outPath,
            resolvedRepo: effectiveRepo,
            contract,
            contractPath,
            hasVerifySpec,
            effectiveDriverArg,
            preArgs,
            baseExtraArgs,
            absDriver,
            runtime: effectiveRuntime,
            featureIds,
            actor,
            scenario,
            surfaceId: surface?.id || null,
            phase: 'doctor',
            code: 'E10_DOCTOR_BLOCKED',
            error,
          })
        : null;
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          phase: 'doctor',
          code: 'E10_DOCTOR_BLOCKED',
          error,
          ...(persisted || {}),
        },
      };
    }
  }

  let absCleanup = null;
  if (cleanupPath) {
    absCleanup = resolvePathAgainst(baseResolveDir, cleanupPath);
    if (!absCleanup || !fs.existsSync(absCleanup) || !fs.statSync(absCleanup).isFile()) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          phase: 'cleanup',
          error: `Cleanup file not found: ${cleanupPath}`,
        },
      };
    }
  }

  const execCwd =
    explicitRepo ||
    (inferredRepo && isWithinDir(process.cwd(), inferredRepo)
      ? process.cwd()
      : inferredRepo && inferredSource === 'contract'
        ? inferredRepo
        : absDriver
          ? path.dirname(absDriver)
          : process.cwd());

  if (!explicitRepo && resolvedRepo && !hasVerifySpec && absDriver && inferredSource === 'cwd' && !isWithinDir(absDriver, resolvedRepo)) {
    resolvedRepo = null;
  }

  if (outPath) {
    const outCheck = validateVerifierOutPath(outPath, { repoDir: resolvedRepo, contractPath });
    if (!outCheck.ok) {
      return {
        earlyReturn: {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: outCheck.code,
          error: outCheck.error,
        },
      };
    }
  }

  const childEnv = scrubEnv ? buildScrubbedEnv() : { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  if (extraEnv && typeof extraEnv === 'object') {
    Object.assign(childEnv, extraEnv);
  }

  const posInv = polyglotCommand
    ? resolvePolyglotInvocation({ ...polyglotCommand, args: baseExtraArgs }, { baseDir: execCwd, env: childEnv })
    : hasVerifySpec
      ? {
          ok: true,
          runtime: 'verify-spec',
          command: effectiveDriverArg === 'node' ? process.execPath : effectiveDriverArg,
          args: baseExtraArgs,
        }
      : resolveRuntimeInvocation(absDriver, { runtime: effectiveRuntime, preArgs, extraArgs: baseExtraArgs });
  if (!posInv.ok) {
    const persisted = !dryRun && outPath
      ? persistBlockedReceipt({
          outPath,
          resolvedRepo,
          contract,
          contractPath,
          hasVerifySpec,
          effectiveDriverArg,
          preArgs,
          baseExtraArgs,
          absDriver,
          runtime: posInv.runtime || effectiveRuntime,
          featureIds,
          actor,
          scenario,
          surfaceId: surface?.id || null,
          phase: 'runtime-probe',
          code: 'E10_RUNTIME_UNAVAILABLE',
          error: posInv.error,
        })
      : null;
    return {
      earlyReturn: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'runtime-probe',
        code: 'E10_RUNTIME_UNAVAILABLE',
        runtime: posInv.runtime,
        driver: effectiveDriverArg,
        error: posInv.error,
        ...(persisted || {}),
      },
    };
  }

  if (dryRun) {
    return {
      earlyReturn: {
        ok: true,
        dry_run: true,
        verdict: 'PASS',
        exitCode: 0,
        driver: effectiveDriverArg,
        runtime: posInv.runtime,
        command: posInv.command,
        args: posInv.args,
        cwd: execCwd,
        phases: [
          ...(absDoctor ? ['doctor'] : []),
          'positive-driver',
          ...(absNeg ? ['negative-control'] : []),
          ...(absCleanup ? ['cleanup', 'artifact-survival'] : []),
        ],
        would_write: outPath ? path.resolve(outPath) : null,
      },
    };
  }

  return {
    earlyReturn: null,
    ctx: {
      resolvedRepo, hasVerifySpec, featureIds, effectiveDriverArg, preArgs, baseExtraArgs,
      absDriver, absNeg, absDoctor, doctorUndeclared, absCleanup, posInv, execCwd, childEnv,
      contract, contractPath, featureMap, outPath, actor, scenario, timeoutMs,
      doctorPath, cleanupPath, negativeControlPath, surfaceId: surface?.id || null,
    },
  };
}
