import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectHostCapabilities, resolveDirectExecutableFromShim } from '../trigger-lint.mjs';
import { sanitizeSecrets, writeFileAtomicSync } from '../store-lock.mjs';
import {
  INFRA_ERROR_RE, TELEMETRY_UNAVAILABLE, RAW_FINAL_MESSAGE_MAX_CHARS,
  MAX_STDOUT_BUF_CHARS, MAX_STDERR_BUF_CHARS, getAllowedEffortsForHarness,
  serializeOutputSchema, registerSignalHandler, unregisterSignalHandler,
  isPlainObject, isNonEmptyString, toStrictPositiveOrUnavailable, killProcessTree,
} from './helpers.mjs';
import { stripReviewNonDecisionRegions, hasNegativeReview } from './parser.mjs';

export function resolveHarnessExecutable(harness, capabilities = null) {
  const caps = capabilities || detectHostCapabilities();
  const cap = caps?.dispatch_capabilities?.[`${harness}_cli`];
  if (!cap?.path) {
    return { ok: false, code: 'E10_CLI_ABSENT', error: `Harness binary "${harness}" not found on PATH` };
  }
  const direct = resolveDirectExecutableFromShim(cap.path);
  if (!direct) {
    return {
      ok: false,
      code: 'E10_SHIM_UNRESOLVED',
      error: `Refusing to invoke Windows shim "${cap.path}" via cmd.exe; direct executable could not be resolved`,
    };
  }
  return { ok: true, command: direct.command, prefixArgs: direct.prefixArgs, binPath: cap.path };
}

export const HARNESS_ALLOWED_API_KEYS = {
  claude: new Set(['ANTHROPIC_API_KEY']),
  codex: new Set(['OPENAI_API_KEY']),
  agy: new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
  opencode: new Set(['OPENCODE_API_KEY']),
  mock: new Set(),
};

export function buildScrubbedChildEnv(harness, sourceEnv = process.env) {
  const allowedKeys = HARNESS_ALLOWED_API_KEYS[String(harness || '').trim().toLowerCase()] || new Set();
  const clean = {};
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    const upper = k.toUpperCase();
    if (allowedKeys.has(upper)) {
      clean[k] = v;
      continue;
    }
    if (
      /^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|DATABASE_URL$|NPM_TOKEN$|NODE_AUTH_TOKEN$|NODE_TEST_CONTEXT$|NODE_TEST_WORKER_ID$)/i.test(k) ||
      /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD)$/i.test(k)
    ) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

export function spawnMonitoredCli({
  reviewer,
  command,
  args,
  cwd,
  env,
  stdinText = null,
  harness,
  timeoutSec = 900,
  stallTimeoutSec = 180,
  maxTurns = 60,
  onProgress = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stdoutTruncated = false;
    let stderrBuf = '';
    let lineRemainder = '';
    let turns = 0;
    let tokensIn = null;
    let tokensOut = null;
    let costUsd = null;
    let finalMessage = '';
    let meaningfulOutput = false;
    let terminationReason = null;
    let infraErrorDetail = null;
    let settled = false;
    let lastProgressAt = 0;
    let lastEventLabel = 'started';

    const emitProgress = (label, force = false) => {
      if (typeof onProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 350) return;
      lastProgressAt = now;
      lastEventLabel = label || lastEventLabel;
      onProgress({
        pid: child.pid || null,
        turns,
        max_turns: maxTurns,
        elapsed_ms: Math.max(0, now - startedAt),
        last_event: lastEventLabel,
        status: terminationReason ? 'terminating' : 'running',
      });
    };

    emitProgress('started', true);

    const killAndMark = (reason, detail = null) => {
      if (terminationReason) return;
      terminationReason = reason;
      if (detail) infraErrorDetail = detail;
      killProcessTree(child.pid);
    };

    const hardTimer = setTimeout(() => killAndMark('timeout', `Exceeded timeout_sec=${timeoutSec}`), Math.max(1, timeoutSec) * 1000);
    let stallTimer = setTimeout(
      () => killAndMark('stalled', `No output activity for stall_timeout_sec=${stallTimeoutSec}`),
      Math.max(1, stallTimeoutSec) * 1000,
    );

    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(
        () => killAndMark('stalled', `No output activity for stall_timeout_sec=${stallTimeoutSec}`),
        Math.max(1, stallTimeoutSec) * 1000,
      );
    };

    const onSignal = () => killAndMark('timeout', 'Interrupted by parent signal');
    registerSignalHandler(onSignal);

    // Provisional text is only meaningful within its own complete turn.
    // Keep the plain legacy format separate from event streams.
    let hasEvents = false;
    let invalidStream = false;
    let pendingResult = false;
    let resultSeen = false;
    let reviewTurnId;
    const hasDecision = (text) => {
      if (!isNonEmptyString(text)) return false;
      const cleaned = stripReviewNonDecisionRegions(text);
      return /"verdict"\s*:|\bVERDICT\s*[:=]/i.test(cleaned) || hasNegativeReview(text);
    };
    const observeReview = (ev) => {
      if (!isNonEmptyString(ev?.type)) {
        invalidStream = true;
        return;
      }
      hasEvents = true;
      const failed = typeof ev.status === 'string' && /^(?:failed|error)$/i.test(ev.status.trim());
      if (ev.is_error || ev.type === 'error' || ev.type === 'turn.failed' ||
          /^error(?:_|$)/i.test(ev.subtype)) invalidStream = true;

      if (harness === 'claude' || harness === 'agy') {
        if (ev.type === 'result' || (harness === 'agy' && ev.type === 'step_finish')) {
          let payload = harness === 'agy' && typeof ev.result !== 'string' ? ev.text : ev.result;
          if (!isNonEmptyString(payload) && isPlainObject(ev.structured_output)) {
            payload = JSON.stringify(ev.structured_output);
          }
          pendingResult = !isNonEmptyString(payload);
          if (failed || resultSeen || (ev.type === 'result' && pendingResult)) invalidStream = true;
          resultSeen = ev.type === 'result' || hasDecision(payload);
        } else if (['assistant', 'turn', 'step_start'].includes(ev.type)) {
          if (resultSeen) invalidStream = true;
          pendingResult = true;
        }
        return;
      }

      const turn = harness === 'codex';
      const message = turn ? ev.type === 'item.completed' && ev.item?.type === 'agent_message' : ev.type === 'text';
      if (turn && (ev.type === 'turn.started' || ev.type === 'turn.completed' || message)) {
        if (ev.type === 'turn.started') reviewTurnId = undefined;
        if (isNonEmptyString(ev.turn_id) || Number.isSafeInteger(ev.turn_id)) {
          if (reviewTurnId !== undefined && reviewTurnId !== ev.turn_id) invalidStream = true;
          reviewTurnId = ev.turn_id;
        }
      }
      if (ev.type === (turn ? 'turn.started' : 'step_start')) {
        if (pendingResult || hasDecision(finalMessage)) invalidStream = true;
        finalMessage = '';
        pendingResult = true;
      } else if (ev.type === (turn ? 'turn.completed' : 'step_finish')) {
        if (failed || !pendingResult) invalidStream = true;
        pendingResult = false;
      } else if (message) {
        const payload = turn ? ev.item.text : ev.part?.text;
        if (!pendingResult) {
          invalidStream = true;
        } else if (!isNonEmptyString(payload)) {
          // Ignore empty/whitespace-only intermediate text chunks without poisoning the stream.
          return;
        } else if (hasDecision(finalMessage)) {
          invalidStream = true;
        }
      }
    };

    const processJsonLine = (trimmed) => {
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        if (reviewer) observeReview(null);
        return;
      }
      const prevTurns = turns;
      try {
        const ev = JSON.parse(trimmed);
        if (reviewer) observeReview(ev);
        if (harness === 'opencode') {
          if (ev.type === 'step_start') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
          } else if (ev.type === 'retry') {
            const errMsg = `${ev.error?.type || ''} ${ev.error?.message || ''}`.trim();
            emitProgress(`retry:${ev.attempt || '?'}`, false);
            if (Number(ev.attempt || 0) >= 3 && !meaningfulOutput) {
              killAndMark('infra_failed', `Provider retry storm (attempt ${ev.attempt}): ${errMsg}`);
            }
          } else if (ev.type === 'error') {
            const errMsg = `${ev.error?.type || ''} ${ev.error?.message || ''}`.trim();
            if (INFRA_ERROR_RE.test(errMsg)) {
              killAndMark('infra_failed', errMsg);
            }
          } else if (ev.type === 'text' && typeof ev.part?.text === 'string' && ev.part.text.trim()) {
            meaningfulOutput = true;
            finalMessage = ev.part.text;
          } else if (ev.type === 'step_finish') {
            const u = ev.part?.tokens || ev.usage;
            if (u) {
              if (typeof u.input === 'number' && u.input > 0) tokensIn = (tokensIn || 0) + u.input;
              if (typeof u.output === 'number' && u.output > 0) tokensOut = (tokensOut || 0) + u.output;
            }
            if (typeof ev.part?.cost === 'number' && ev.part.cost > 0) {
              costUsd = (costUsd || 0) + ev.part.cost;
            }
          }
        } else if (harness === 'codex') {
          if (ev.type === 'turn.started') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
          } else if (ev.type === 'turn.completed' && ev.usage) {
            if (typeof ev.usage.input_tokens === 'number' && ev.usage.input_tokens > 0) {
              tokensIn = (tokensIn || 0) + ev.usage.input_tokens;
            }
            if (typeof ev.usage.output_tokens === 'number' && ev.usage.output_tokens > 0) {
              tokensOut = (tokensOut || 0) + ev.usage.output_tokens;
            }
          } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text.trim()) {
            meaningfulOutput = true;
            finalMessage = ev.item.text;
          }
        } else if (harness === 'claude') {
          if (ev.type === 'assistant') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
            const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
            const texts = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
            if (texts.length > 0) {
              meaningfulOutput = true;
              finalMessage = texts.join('\n');
            }
          } else if (ev.type === 'result') {
            if (typeof ev.result === 'string' && ev.result.trim()) {
              meaningfulOutput = true;
              finalMessage = ev.result;
            } else if (isPlainObject(ev.structured_output)) {
              meaningfulOutput = true;
              finalMessage = JSON.stringify(ev.structured_output);
            }
            if (ev.usage) {
              if (typeof ev.usage.input_tokens === 'number' && ev.usage.input_tokens > 0) {
                tokensIn = (tokensIn || 0) + ev.usage.input_tokens;
              }
              if (typeof ev.usage.output_tokens === 'number' && ev.usage.output_tokens > 0) {
                tokensOut = (tokensOut || 0) + ev.usage.output_tokens;
              }
            }
            if (typeof ev.total_cost_usd === 'number' && ev.total_cost_usd > 0) {
              costUsd = (costUsd || 0) + ev.total_cost_usd;
            }
            if (ev.is_error && INFRA_ERROR_RE.test(String(ev.result || ''))) {
              killAndMark('infra_failed', String(ev.result || 'claude provider error'));
            }
          }
        } else if (harness === 'agy') {
          if (ev.type === 'assistant' || ev.type === 'turn' || ev.type === 'step_start') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
            const text =
              typeof ev.text === 'string'
                ? ev.text
                : typeof ev.part?.text === 'string'
                  ? ev.part.text
                  : Array.isArray(ev.message?.content)
                    ? ev.message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
                    : '';
            if (text.trim()) {
              meaningfulOutput = true;
              finalMessage = text;
            }
          } else if (ev.type === 'result' || ev.type === 'step_finish') {
            const resText =
              typeof ev.result === 'string' && ev.result.trim()
                ? ev.result
                : typeof ev.text === 'string' && ev.text.trim()
                  ? ev.text
                  : isPlainObject(ev.structured_output)
                    ? JSON.stringify(ev.structured_output)
                    : '';
            if (resText.trim()) {
              meaningfulOutput = true;
              finalMessage = resText;
            }
            const u = ev.usage || ev.part?.tokens;
            if (u) {
              const inTok = u.input_tokens ?? u.input;
              const outTok = u.output_tokens ?? u.output;
              if (typeof inTok === 'number' && inTok > 0) tokensIn = (tokensIn || 0) + inTok;
              if (typeof outTok === 'number' && outTok > 0) tokensOut = (tokensOut || 0) + outTok;
            }
            const c = ev.total_cost_usd ?? ev.cost ?? ev.part?.cost;
            if (typeof c === 'number' && c > 0) costUsd = (costUsd || 0) + c;
            if (ev.is_error && INFRA_ERROR_RE.test(resText)) {
              killAndMark('infra_failed', resText);
            }
          }
        }
        if (ev.type) {
          emitProgress(turns > prevTurns ? `turn:${turns}` : String(ev.type), turns > prevTurns);
        }
      } catch {
        if (reviewer) observeReview(null);
      }
    };

    child.stdout.on('data', (chunk) => {
      resetStallTimer();
      const text = chunk.toString('utf8');
      if (stdoutBuf.length + text.length > MAX_STDOUT_BUF_CHARS) {
        stdoutTruncated = true;
        stdoutBuf = (stdoutBuf + text).slice(-MAX_STDOUT_BUF_CHARS);
      } else {
        stdoutBuf += text;
      }
      lineRemainder += text;
      const lines = lineRemainder.split(/\r?\n/);
      lineRemainder = lines.pop() ?? '';
      for (const line of lines) {
        processJsonLine(line.trim());
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStallTimer();
      const errText = chunk.toString('utf8');
      if (stderrBuf.length + errText.length > MAX_STDERR_BUF_CHARS) {
        stderrBuf = (stderrBuf + errText).slice(-MAX_STDERR_BUF_CHARS);
      } else {
        stderrBuf += errText;
      }
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {
        // ignore EPIPE if child exited early
      });
      child.stdin.end(stdinText, 'utf8');
    }

    const finalize = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(stallTimer);
      unregisterSignalHandler(onSignal);

      if (lineRemainder.trim()) processJsonLine(lineRemainder.trim());
      const durationMs = Math.max(0, Date.now() - startedAt);
      const combinedErr = `${infraErrorDetail || ''}\n${stderrBuf}`.trim();
      const incomplete = reviewer && hasEvents && (invalidStream || pendingResult || !finalMessage);
      const rawBase = incomplete
        ? 'Incomplete or ambiguous review stream'
        : sanitizeSecrets(finalMessage || stdoutBuf);
      const rawTruncated =
        rawBase.length > RAW_FINAL_MESSAGE_MAX_CHARS || (!finalMessage && stdoutTruncated);
      const rawFinalMessage = rawTruncated
        ? rawBase.slice(0, RAW_FINAL_MESSAGE_MAX_CHARS - 12) + '\n[truncated]'
        : rawBase;
      const message = incomplete ? 'Incomplete or ambiguous review stream' : sanitizeSecrets(finalMessage || stdoutBuf.slice(-1000));
      const truncated = message.length > 3000 || (!finalMessage && (stdoutTruncated || stdoutBuf.length > 1000));

      let status = 'ok';
      if (spawnErr) {
        status = 'blocked';
      } else if (terminationReason) {
        status = terminationReason;
      } else if (exitCode !== 0) {
        status = INFRA_ERROR_RE.test(combinedErr) && !meaningfulOutput ? 'infra_failed' : 'failed';
      }

      resolve({
        ok: status === 'ok',
        status,
        exit_code: exitCode,
        turns,
        duration_ms: durationMs,
        tokens_in: toStrictPositiveOrUnavailable(tokensIn),
        tokens_out: toStrictPositiveOrUnavailable(tokensOut),
        cost_usd: toStrictPositiveOrUnavailable(costUsd),
        final_message: truncated ? message.slice(0, 2980) + '\n[truncated]' : message,
        raw_final_message: rawFinalMessage,
        stderr_excerpt: sanitizeSecrets(combinedErr).slice(0, 1000),
        error: spawnErr ? spawnErr.message : infraErrorDetail || null,
      });
    };

    child.on('error', (err) => finalize(2, err));
    child.on('close', (code) => finalize(code ?? 1, null));
  });
}
