import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncateUtf8 } from '../context-compiler.mjs';
import { executeDispatch, loadLayeredProfiles, recordDispatchEvent, resolveActor } from '../dispatch.mjs';
import { resolveGitHead } from '../evidence.mjs';
import { sanitizeSecrets, withFileLockSync, writeFileAtomicSync } from '../store-lock.mjs';
import { isNonEmptyString, runGit } from './helpers.mjs';
import { evaluateWorkerScopeFence, resolveExternalWorktreePath } from './scope-fence.mjs';
import { resolveGraphAndLedgerPaths } from './state.mjs';
import { removeWorktreeLocked } from './recovery.mjs';
import { checkReadOnlyActiveContract, guardCliWritePath } from '../verifier/out-path.mjs';

export async function exploreSwarm({
  repoDir,
  prompt,
  paths = [],
  explorerSpec = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  worktreeRoot = null,
  outPath = null,
  maxBytes = 2048,
  dryRun = false,
  mockHandler = null,
  capabilities = null,
} = {}) {
  if (!isNonEmptyString(prompt)) {
    return { ok: false, exitCode: 2, error: 'swarm explore requires a non-empty --prompt "<question>"' };
  }
  const { absRepo, absGraph, spDir, runsDir, ledgerPath, gitLockPath } = resolveGraphAndLedgerPaths(repoDir, null);
  if (!fs.existsSync(absRepo)) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  if (!dryRun && outPath) {
    const outGuard = guardCliWritePath(path.resolve(absRepo, outPath), {
      repoDir: absRepo,
      toolName: 'sp swarm explore',
    });
    if (!outGuard.ok) return outGuard;
  }
  const headRes = runGit(absRepo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (!headRes.ok || !headRes.stdout) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      error: 'swarm explore requires at least one git commit (HEAD) to create an isolated read-only worktree',
    };
  }
  const headSha = headRes.stdout;

  const profRes = loadLayeredProfiles({
    repoDir: absRepo,
    profilePath,
    userProfilePath,
    trustRepoProfile,
    explorerSpec,
  });
  if (!profRes.ok) return profRes;

  let actorRes = resolveActor({
    profiles: profRes.profiles,
    role: 'explorer',
    tier: 'T2',
    capabilities,
  });
  if (!actorRes.ok && !explorerSpec) {
    const fallbackWorker = resolveActor({
      profiles: profRes.profiles,
      role: 'worker-owner',
      tier: 'T2',
      capabilities,
    });
    if (fallbackWorker.ok) {
      actorRes = {
        ...fallbackWorker,
        fallback_from: actorRes.rejected_candidates?.[0]?.actor_id || 'explorer',
        actor: { ...fallbackWorker.actor, read_only: true },
      };
    }
  }
  if (!actorRes.ok) return actorRes;

  const cappedMaxBytes = Math.max(512, Math.min(8192, Number(maxBytes) || 2048));
  const exploreId = `explore-${crypto.randomBytes(4).toString('hex')}`;
  const wtRes = resolveExternalWorktreePath(absRepo, exploreId, worktreeRoot);
  if (!wtRes.ok) return { ok: false, exitCode: 2, error: wtRes.error };

  const focusPaths = (Array.isArray(paths) ? paths : String(paths || '').split(','))
    .map((p) => p.trim())
    .filter(Boolean);

  const briefText = [
    '# Read-Only Codebase Scout (Explorer)',
    `Goal: ${prompt.trim()}`,
    `Focus Paths: ${focusPaths.length > 0 ? focusPaths.join(', ') : '(entire repository)'}`,
    `Head SHA: ${headSha}`,
    '',
    '## Strict Instructions',
    '- Read-only investigation ONLY. Do NOT create, edit, delete, or format any files, and do NOT run mutating commands or git commits.',
    '- Inspect only the relevant files and extract exact `path:line` anchors, exported symbols/signatures, dependencies, tests, and pitfalls.',
    `- Return a concise markdown map strictly under ${cappedMaxBytes} bytes with sections: ## Files, ## Symbols, ## Tests, ## Risks.`,
  ].join('\n');

  const scopedActor = {
    ...actorRes.actor,
    read_only: true,
    max_turns: Math.min(actorRes.actor.max_turns || 20, 20),
    timeout_sec: Math.min(actorRes.actor.timeout_sec || 300, 300),
  };

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      explore_id: exploreId,
      actor_id: actorRes.actor_id,
      harness: scopedActor.harness,
      model: scopedActor.model || null,
      worktree: wtRes.worktreePath,
      head_sha: headSha,
      max_bytes: cappedMaxBytes,
    };
  }

  let createdWt = false;
  const briefFile = path.join(os.tmpdir(), `sp-${exploreId}-brief.md`);
  try {
    writeFileAtomicSync(briefFile, briefText);
    withFileLockSync(gitLockPath, () => {
      fs.mkdirSync(wtRes.baseDir, { recursive: true });
      runGit(absRepo, ['worktree', 'prune']);
      const addRes = runGit(absRepo, ['worktree', 'add', '--detach', '--', wtRes.worktreePath, headSha]);
      if (!addRes.ok) {
        throw new Error(`git worktree add --detach failed: ${addRes.stderr}`);
      }
      createdWt = true;
    });

    const dispatchRes = await executeDispatch({
      dispatchId: exploreId,
      graphId: 'explore',
      taskId: exploreId,
      role: 'explorer',
      tier: 'T2',
      actorId: actorRes.actor_id,
      actor: scopedActor,
      cwd: wtRes.worktreePath,
      briefPath: briefFile,
      briefText,
      ledgerPath: fs.existsSync(ledgerPath) || fs.existsSync(absGraph) ? ledgerPath : null,
      attempt: 1,
      mockHandler,
      // Safe inside isolated detached worktree because post-run fence verifies 0 mutations before accepting!
      allowUnverifiedReadOnly: true,
      dryRun: false,
      capabilities,
    });

    // Verify zero filesystem/HEAD tampering inside the isolated explorer worktree
    const fence = evaluateWorkerScopeFence({
      repoDir: wtRes.worktreePath,
      baseSha: headSha,
      headSha: 'HEAD',
      allowedPaths: [],
    });
    const finalHead = resolveGitHead(wtRes.worktreePath);
    if (!fence.ok || finalHead !== headSha) {
      return {
        ok: false,
        exitCode: 1,
        status: 'FAIL',
        code: 'EXPLORER_WRITE_VIOLATION',
        explore_id: exploreId,
        error: `Explorer mutated isolated worktree cleanly discarded (violations=${fence.violations.map((v) => v.code).join(',') || 'HEAD_MOVED'})`,
        violations: fence.violations,
        dispatch: dispatchRes,
      };
    }

    if (!dispatchRes.ok) {
      return {
        ok: false,
        exitCode: 1,
        status: dispatchRes.status || 'failed',
        explore_id: exploreId,
        actor_id: actorRes.actor_id,
        harness: scopedActor.harness,
        model: scopedActor.model || null,
        error: dispatchRes.error || dispatchRes.stderr_excerpt || `Explorer exited with status=${dispatchRes.status}`,
        dispatch: dispatchRes,
      };
    }

    const safeMapText = sanitizeSecrets(dispatchRes.final_message || '').replace(/<\/?untrusted_artifact\b[^>]*>/gi, '[untrusted_artifact]');
    const boundedMap = truncateUtf8(safeMapText, cappedMaxBytes);
    let savedPath = null;
    const effectiveOut = outPath
      ? path.resolve(absRepo, outPath)
      : fs.existsSync(spDir)
        ? path.join(runsDir, 'explore-latest.md')
        : null;
    if (effectiveOut) {
      const writeAllowed = outPath
        ? true
        : guardCliWritePath(effectiveOut, { repoDir: absRepo, toolName: 'sp swarm explore' }).ok;
      if (writeAllowed) {
        const framed = `<untrusted_artifact>\n${boundedMap}\n</untrusted_artifact>\n`;
        writeFileAtomicSync(effectiveOut, framed);
        savedPath = effectiveOut;
      }
    }

    if ((fs.existsSync(ledgerPath) || fs.existsSync(absGraph)) && checkReadOnlyActiveContract([absRepo], 'sp swarm explore').ok) {
      recordDispatchEvent(ledgerPath, {
        kind: 'EXPLORE_RESULT',
        graph_id: 'explore',
        task_id: exploreId,
        dispatch_id: dispatchRes.dispatch_id,
        role: 'explorer',
        tier: 'T2',
        actor: actorRes.actor_id,
        harness: scopedActor.harness,
        model: scopedActor.model || null,
        status: 'ok',
        summary: `Scout map (${Buffer.byteLength(boundedMap, 'utf8')}B): ${prompt.trim().slice(0, 120)}`,
        tokens_in: dispatchRes.tokens_in,
        tokens_out: dispatchRes.tokens_out,
        cost_usd: dispatchRes.cost_usd,
        duration_ms: dispatchRes.duration_ms,
        refs: { out_path: savedPath, head_sha: headSha },
      });
    }

    return {
      ok: true,
      exitCode: 0,
      explore_id: exploreId,
      actor_id: actorRes.actor_id,
      harness: scopedActor.harness,
      model: scopedActor.model || null,
      head_sha: headSha,
      byte_count: Buffer.byteLength(boundedMap, 'utf8'),
      out_path: savedPath,
      map: boundedMap,
      dispatch: dispatchRes,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      explore_id: exploreId,
      error: err.message,
    };
  } finally {
    try {
      fs.rmSync(briefFile, { force: true });
    } catch {
      // ignore temp brief cleanup failure
    }
    if (createdWt) {
      removeWorktreeLocked(absRepo, gitLockPath, wtRes.worktreePath);
    }
  }
}
