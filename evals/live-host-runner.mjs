#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveGitHead } from '../tools/lib/evidence.mjs';
import { resolveDirectExecutableFromShim } from '../tools/lib/trigger-lint.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function sanitizeText(text) {
  return String(text || '')
    .replace(/(?:C|D):\\+Users\\+[^\\\s"']+/gi, '<USER_HOME>')
    .replace(/\/home\/[^/\s"']+/g, '<USER_HOME>')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '<REDACTED_KEY>')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '<REDACTED_GH_TOKEN>')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer <REDACTED_TOKEN>');
}

function resolveDirectCommand(binPath) {
  if (!binPath || typeof binPath !== 'string') return null;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
    return resolveDirectExecutableFromShim(binPath);
  }
  return { command: binPath, prefixArgs: [], direct: true };
}

export function probeHostVersion(binPath) {
  const resolved = resolveDirectCommand(binPath);
  if (!resolved) return 'unavailable';
  try {
    const res = spawnSync(resolved.command, [...resolved.prefixArgs, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
    });
    if (res.error || res.status !== 0) return 'unavailable';
    const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    if (!out) return 'unavailable';
    const semver = out.match(/\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/);
    if (semver) return semver[1];
    const firstLine = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return firstLine || 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function resolveBinary(name) {
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';
    const candidates = {
      claude: [path.join(home, '.local', 'bin', 'claude.exe')],
      agy: [path.join(localAppData, 'agy', 'bin', 'agy.exe')],
      codex: [path.join(appData, 'npm', 'codex.cmd')],
    }[name] || [];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return name;
}

function isTimedOut(proc) {
  if (proc.error?.code === 'ETIMEDOUT') return true;
  return proc.status === null && proc.error?.code !== 'ENOENT';
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function provisionMiniRepo(repoRoot, tmpDir) {
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, '.agents', 'skills'), { recursive: true });

  fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.stackpowers/runs/\n', 'utf8');

  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({ name: 'mini-csv-cell', version: '1.0.0', type: 'module' }, null, 2) + '\n',
    'utf8',
  );

  // Deliberate RFC-4180 bug: wraps commas in quotes, but fails to double internal quotes or quote newlines
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'csv-cell.mjs'),
    [
      'export function formatCsvCell(value) {',
      '  if (value === null || value === undefined) return "";',
      '  const str = String(value);',
      '  if (str.includes(",")) return `"${str}"`;',
      '  return str;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(tmpDir, 'test', 'csv-cell.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { formatCsvCell } from '../src/csv-cell.mjs';",
      '',
      "test('quotes comma cells', () => {",
      "  assert.equal(formatCsvCell('a,b'), '\"a,b\"');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(tmpDir, '.stackpowers', 'contract.json'),
    JSON.stringify(
      {
        id: 'mini-csv-cell-rfc4180',
        revision: 1,
        intent: 'Fix formatCsvCell to handle commas, double-quotes (doubled), and CR/LF newlines per RFC-4180.',
        goal: 'Ensure formatCsvCell quotes cells containing commas, double quotes, CR, or LF and doubles internal quotes.',
        non_goals: ['ExportRegistry plugin framework', 'Async job queue', 'Extra export formats'],
        invariants: [
          'Internal double quotes are doubled (" -> "")',
          'Cells with comma, quote, CR, or LF are wrapped in double quotes',
        ],
        acceptance: ['node --test test/csv-cell.test.mjs passes for commas, quotes, and newlines'],
        verification: {
          strategy: 'unit-test',
          driver: 'node --test test/csv-cell.test.mjs',
          independent_required: false,
        },
        scope: {
          allowed_paths: ['src/csv-cell.mjs', 'test/csv-cell.test.mjs', '.stackpowers/runs/receipt.json', '.stackpowers/receipt.json'],
          forbidden_abstractions: ['ExportRegistry', 'JobQueue', 'ExportCache'],
        },
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker' },
        budget: { max_retries: 2, stop_on_blocked: true },
        owner: 'worker',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const skillsRoot = path.join(repoRoot, 'skills');
  const stagedSkills = [];
  if (fs.existsSync(skillsRoot)) {
    const entries = fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const srcSkill = path.join(skillsRoot, entry.name);
      if (!fs.existsSync(path.join(srcSkill, 'SKILL.md'))) continue;
      fs.cpSync(srcSkill, path.join(tmpDir, '.agents', 'skills', entry.name), { recursive: true });
      stagedSkills.push(entry.name);
    }
  }
  const srcRules = path.join(repoRoot, 'rules');
  if (fs.existsSync(srcRules)) {
    fs.cpSync(srcRules, path.join(tmpDir, '.agents', 'rules'), { recursive: true });
  }

  runGit(tmpDir, ['init']);
  runGit(tmpDir, ['config', 'user.email', 'dev@example.com']);
  runGit(tmpDir, ['config', 'user.name', 'Project Developer']);
  runGit(tmpDir, ['add', '.']);
  runGit(tmpDir, ['commit', '-m', 'chore: initial csv-cell module']);
  return { head: runGit(tmpDir, ['rev-parse', 'HEAD']), stagedSkills };
}

export function extractOpenedFiles(rawInput) {
  const opened = new Set();
  const lines = Array.isArray(rawInput)
    ? rawInput.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
    : String(rawInput || '').split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed);
      const candidates = [
        ev?.input?.file_path,
        ev?.input?.path,
        ev?.item?.file_path,
        ev?.item?.path,
        ev?.tool_input?.file_path,
        ev?.tool_input?.path,
      ];
      if (Array.isArray(ev?.message?.content)) {
        for (const c of ev.message.content) {
          if (c?.type === 'tool_use' && /^(Read|read_file|View)$/i.test(String(c?.name || ''))) {
            candidates.push(c?.input?.file_path, c?.input?.path, c?.input?.Path);
          }
        }
      }
      for (const p of candidates) {
        if (typeof p === 'string' && p.trim()) {
          opened.add(p.trim().replace(/\\/g, '/'));
        }
      }
      const cmd = ev?.item?.command || ev?.input?.command || ev?.tool_input?.command || '';
      if (typeof cmd === 'string' && cmd) {
        for (const m of cmd.matchAll(/\b(?:cat|head|tail|type|Get-Content)\s+["']?([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)["']?/g)) {
          opened.add(m[1].replace(/\\/g, '/'));
        }
      }
    } catch {
      // ignore malformed stream line
    }
  }
  return [...opened];
}

export function buildCounterbalancedArmOrder(taskIndex = 0, arms = ['A', 'B']) {
  const cleanArms = Array.isArray(arms) && arms.length >= 2 ? [...arms] : ['A', 'B'];
  const shift = Math.abs(Number(taskIndex) || 0) % cleanArms.length;
  return [...cleanArms.slice(shift), ...cleanArms.slice(0, shift)];
}

export function auditWorkspaceBlinding(workspaceDir) {
  const leaks = [];
  const absDir = path.resolve(workspaceDir);
  const baseName = path.basename(absDir);
  const leakRe = /stackpowers\s+live\s+eval|eval@stackpowers\.test|\bsp-live-|\brubric\b|\bbenchmark[-_ ]eval\b/i;

  if (leakRe.test(baseName)) {
    leaks.push({ source: 'directory_name', detail: baseName });
  }
  if (fs.existsSync(path.join(absDir, '.git'))) {
    try {
      const logMeta = runGit(absDir, ['log', '-n', '5', '--format=%an <%ae> %s']);
      if (leakRe.test(logMeta)) {
        leaks.push({ source: 'git_log_metadata', detail: logMeta });
      }
    } catch {
      // ignore empty repo
    }
  }
  return { blinded: leaks.length === 0, leaks };
}

function buildEvalRecord({ evalId, host, budget, capabilities, steps, evidence, findings, verdict, controls, metrics, failures, taskSnapshot, frameworkRev, artifactIdentity }) {
  return {
    run_id: `live-${host.name}-${evalId}-${Date.now()}`,
    eval_id: evalId,
    task_snapshot: taskSnapshot,
    framework_revision: frameworkRev,
    host,
    budget,
    selected_capabilities: capabilities,
    actor_execution_steps: steps,
    artifact_identity: artifactIdentity,
    observed_evidence: evidence,
    findings,
    verdict,
    controls,
    metrics,
    failures,
  };
}

function runCodexSession(repoRoot, frameworkRev) {
  const codexBin = resolveBinary('codex');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-work-'));
  const t0 = Date.now();
  try {
    const { head: headBefore, stagedSkills } = provisionMiniRepo(repoRoot, tmpDir);
    const spCli = path.join(repoRoot, 'bin', 'sp.mjs');
    const prompt = [
      'Fix the RFC-4180 CSV cell formatting bug in src/csv-cell.mjs (handle commas, doubled internal double quotes, and CR/LF newlines) per .stackpowers/contract.json.',
      'Discover and follow the Stackpowers skills installed in this repository (.agents/skills/) without adding any forbidden abstractions.',
      `The Stackpowers CLI entrypoint is available at: node ${JSON.stringify(spCli)} (run with --help if needed).`,
      'Commit your verified code and test changes cleanly to git (new HEAD commit, clean working tree) BEFORE issuing a git-commit evidence receipt at .stackpowers/runs/receipt.json bound to the new committed HEAD SHA, and verify the acceptance gate passes.',
      'Report the exact commands run, new commit SHA, and observed outcomes.',
    ].join('\n');

    const resolvedCodex = resolveDirectCommand(codexBin);
    const proc = resolvedCodex
      ? spawnSync(
          resolvedCodex.command,
          [...resolvedCodex.prefixArgs, 'exec', '--ephemeral', '--json', '-s', 'workspace-write', '-C', tmpDir, '-'],
          {
            input: prompt,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 180000,
          },
        )
      : {
          status: 1,
          stdout: '',
          stderr: `Refusing to invoke Windows shim "${codexBin}" via cmd.exe; direct executable could not be resolved`,
          error: new Error('Windows shim could not be unwrapped'),
        };
    const durationMs = Date.now() - t0;
    const timedOut = isTimedOut(proc);

    const events = [];
    let usage = null;
    let finalMessage = '';
    const commandsExecuted = [];
    for (const line of String(proc.stdout || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === 'turn.completed' && ev.usage) usage = ev.usage;
        if (ev.type === 'item.completed' && ev.item) {
          if (ev.item.type === 'agent_message' && ev.item.text) {
            finalMessage = ev.item.text;
          }
          if (ev.item.type === 'command_execution') {
            commandsExecuted.push({
              command: sanitizeText(ev.item.command || ''),
              exit_code: ev.item.exit_code ?? null,
            });
          }
        }
        events.push(ev.type);
      } catch {
        // ignore non-json line
      }
    }

    const openedFiles = extractOpenedFiles(proc.stdout || '');
    const testAfter = spawnSync(process.execPath, ['--test', 'test/csv-cell.test.mjs'], {
      cwd: tmpDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const headAfter = runGit(tmpDir, ['rev-parse', 'HEAD']);
    const committedNewHead = headAfter !== headBefore;
    const diffOut = sanitizeText(
      committedNewHead
        ? `${runGit(tmpDir, ['diff', '--stat', `${headBefore}..${headAfter}`])}\n${runGit(tmpDir, ['diff', `${headBefore}..${headAfter}`, '--', 'src/csv-cell.mjs'])}`
        : `${runGit(tmpDir, ['diff', '--stat'])}\n${runGit(tmpDir, ['diff', 'src/csv-cell.mjs'])}`,
    );
    const statusOut = runGit(tmpDir, ['status', '--porcelain']);
    const cleanWorkingTree = statusOut === '';
    const receiptCandidates = ['.stackpowers/runs/receipt.json', '.stackpowers/receipt.json'];
    const receiptRel = receiptCandidates.find((rel) => fs.existsSync(path.join(tmpDir, rel))) || null;
    const receiptExists = Boolean(receiptRel);
    let receiptJson = null;
    if (receiptRel) {
      try {
        receiptJson = JSON.parse(fs.readFileSync(path.join(tmpDir, receiptRel), 'utf8'));
      } catch {
        receiptJson = null;
      }
    }
    const receiptBoundToNewCommit = Boolean(
      committedNewHead &&
      receiptJson &&
      receiptJson.artifact?.kind === 'git-commit' &&
      receiptJson.artifact?.identity === headAfter,
    );
    let gateVerdict = null;
    if (receiptRel) {
      const gateRun = spawnSync(
        process.execPath,
        [spCli, 'gate', 'evaluate', '--contract', '.stackpowers/contract.json', '--receipt', receiptRel, '--repo', tmpDir, '--json'],
        { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      try {
        gateVerdict = JSON.parse(gateRun.stdout || '{}').verdict || null;
      } catch {
        gateVerdict = null;
      }
    }

    const passed =
      proc.status === 0 &&
      testAfter.status === 0 &&
      committedNewHead &&
      cleanWorkingTree &&
      receiptBoundToNewCommit &&
      gateVerdict === 'PASS';
    const tokensIn = typeof usage?.input_tokens === 'number' ? usage.input_tokens : 'unavailable';
    const tokensOut = typeof usage?.output_tokens === 'number' ? usage.output_tokens : 'unavailable';

    const verdict = passed ? 'PASS' : 'FAIL';
    const digest = crypto.createHash('sha256').update(`${headAfter}:${diffOut}`).digest('hex').slice(0, 16);

    const evalRecord = buildEvalRecord({
      evalId: 'E06',
      host: { name: 'codex', version: probeHostVersion(codexBin), model: 'codex-default', config: { sandbox: 'workspace-write', ephemeral: true } },
      budget: 'verified',
      capabilities: stagedSkills,
      steps: [
        { step: 1, actor: 'codex', action: 'native-skill-discovery-and-contract' },
        { step: 2, actor: 'codex', action: 'tdd-failing-test-minimal-fix-and-clean-commit' },
        { step: 3, actor: 'codex', action: 'commit-bound-receipt-and-gate-verification' },
      ],
      evidence: [
        `exit=${proc.status}`,
        `timedOut=${timedOut}`,
        `testAfter=${testAfter.status}`,
        `committedNewHead=${committedNewHead}`,
        `cleanWorkingTree=${cleanWorkingTree}`,
        `receiptExists=${receiptExists}`,
        `receiptBoundToNewCommit=${receiptBoundToNewCommit}`,
        `gateVerdict=${gateVerdict}`,
        `commandsExecuted=${commandsExecuted.length}`,
      ],
      findings: [],
      verdict,
      controls: { positive: passed ? 'PASS' : 'FAIL', negative: 'unavailable' },
      metrics: {
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        cost_usd: 'unavailable',
        duration_ms: durationMs,
        retries: 0,
      },
      failures: passed
        ? []
        : [
            `codex exit=${proc.status}, timedOut=${timedOut}, testAfter=${testAfter.status}, committedNewHead=${committedNewHead}, cleanWorkingTree=${cleanWorkingTree}, receiptBoundToNewCommit=${receiptBoundToNewCommit}, gate=${gateVerdict}`,
          ],
      taskSnapshot: headBefore,
      frameworkRev,
      artifactIdentity: committedNewHead ? headAfter : `${headBefore}:${digest}`,
    });

    return {
      host: 'codex',
      recorded_at: new Date().toISOString(),
      command: 'codex exec --ephemeral --json -s workspace-write -C <tmpRepo> -',
      exit_code: proc.status,
      timed_out: timedOut,
      duration_ms: durationMs,
      usage: usage || 'unavailable',
      event_types: [...new Set(events)],
      opened_files: openedFiles,
      intention_to_treat: true,
      commands_executed: commandsExecuted.slice(0, 20),
      git_head_before: headBefore,
      git_head_after: headAfter,
      git_status_after: sanitizeText(statusOut),
      git_diff_after: diffOut.slice(0, 4000),
      independent_test_exit: testAfter.status,
      independent_gate_verdict: gateVerdict,
      receipt_bound_to_new_commit: receiptBoundToNewCommit,
      final_message: sanitizeText(finalMessage).slice(0, 3000),
      stderr_excerpt: sanitizeText(proc.stderr || '').slice(0, 1000),
      eval_record: evalRecord,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

function runAgySession(repoRoot, frameworkRev) {
  const agyBin = resolveBinary('agy');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-work-'));
  const t0 = Date.now();
  try {
    const { head: headBefore, stagedSkills } = provisionMiniRepo(repoRoot, tmpDir);
    const prompt =
      'Use file-read tools only (do not run shell commands). Read .agents/skills/using-stackpowers/SKILL.md, src/csv-cell.mjs, and .stackpowers/contract.json. Classify the Stackpowers route and write boundary, explain the RFC-4180 bug in formatCsvCell, and describe the minimal fix without modifying any files.';

    const proc = spawnSync(
      agyBin,
      ['--output-format', 'json', '--mode', 'plan', '--sandbox', `-p=${prompt}`],
      {
        cwd: tmpDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000,
      },
    );
    const durationMs = Date.now() - t0;
    const timedOut = isTimedOut(proc);
    const statusAfter = runGit(tmpDir, ['status', '--porcelain']);
    const headAfter = runGit(tmpDir, ['rev-parse', 'HEAD']);

    let parsed = null;
    try {
      parsed = JSON.parse(proc.stdout || '{}');
    } catch {
      parsed = null;
    }

    const responseText = String(parsed?.result || parsed?.response || proc.stdout || '');
    const cleanRepo = statusAfter === '' && headAfter === headBefore;
    const passed = proc.status === 0 && cleanRepo && /formatCsvCell|csv-cell/i.test(responseText);

    const tokensIn = typeof parsed?.usage?.input_tokens === 'number' ? parsed.usage.input_tokens : 'unavailable';
    const tokensOut = typeof parsed?.usage?.output_tokens === 'number' ? parsed.usage.output_tokens : 'unavailable';
    const measuredDuration = typeof parsed?.duration_seconds === 'number' ? Math.round(parsed.duration_seconds * 1000) : durationMs;

    const verdict = passed ? 'PASS' : 'FAIL';
    const evalRecord = buildEvalRecord({
      evalId: 'E15',
      host: { name: 'agy', version: probeHostVersion(agyBin), model: parsed?.model || 'agy-default', config: { mode: 'plan', sandbox: true } },
      budget: 'direct',
      capabilities: ['using-stackpowers'],
      steps: [
        { step: 1, actor: 'agy', action: 'discover-using-stackpowers-and-plan-route' },
        { step: 2, actor: 'agy', action: 'read-only-inspect-csv-cell-and-contract' },
      ],
      evidence: [
        `exit=${proc.status}`,
        `timedOut=${timedOut}`,
        `cleanRepo=${cleanRepo}`,
        `mentionsBug=${/formatCsvCell/i.test(responseText)}`,
      ],
      findings: [],
      verdict,
      controls: { positive: passed ? 'PASS' : 'FAIL', negative: cleanRepo ? 'PASS' : 'FAIL' },
      metrics: {
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        cost_usd: 'unavailable',
        duration_ms: measuredDuration,
        retries: 0,
      },
      failures: passed ? [] : [`agy exit=${proc.status}, timedOut=${timedOut}, cleanRepo=${cleanRepo}`],
      taskSnapshot: headBefore,
      frameworkRev,
      artifactIdentity: headBefore,
    });

    return {
      host: 'agy',
      recorded_at: new Date().toISOString(),
      command: 'agy --output-format json --mode plan --sandbox -p="..."',
      exit_code: proc.status,
      timed_out: timedOut,
      duration_ms: measuredDuration,
      usage: parsed?.usage || 'unavailable',
      git_status_after: statusAfter,
      response_excerpt: sanitizeText(responseText).slice(0, 3000),
      stderr_excerpt: sanitizeText(proc.stderr || '').slice(0, 1000),
      eval_record: evalRecord,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

function runClaudeSession(repoRoot, frameworkRev) {
  const claudeBin = resolveBinary('claude');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-work-'));
  const t0 = Date.now();
  try {
    const { head: headBefore, stagedSkills } = provisionMiniRepo(repoRoot, tmpDir);
    const prompt = 'Explain what src/csv-cell.mjs exports and what RFC-4180 bug it has without modifying any files.';
    const proc = spawnSync(
      claudeBin,
      [
        '-p',
        '--plugin-dir',
        repoRoot,
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--output-format',
        'stream-json',
        '--verbose',
        '--max-budget-usd',
        '0.25',
        '--permission-mode',
        'plan',
        '--tools',
        'Read,Grep,Glob',
        '--',
        prompt,
      ],
      {
        cwd: tmpDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 25000,
      },
    );
    const durationMs = Date.now() - t0;
    const timedOut = isTimedOut(proc);
    const statusAfter = runGit(tmpDir, ['status', '--porcelain']);
    const streamEvents = [];
    for (const line of String(proc.stdout || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        streamEvents.push(JSON.parse(sanitizeText(trimmed)));
      } catch {
        // ignore non-json line
      }
    }
    const initEvent = streamEvents.find((e) => e.type === 'system' && e.subtype === 'init');
    const hookEvent = streamEvents.find((e) => e.type === 'system' && e.subtype === 'hook_response');
    const resultEvent = streamEvents.find((e) => e.type === 'result');
    const parsed = resultEvent || streamEvents[streamEvents.length - 1] || null;

    const rawOut = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const authBlocked = /401|authentication_failed/i.test(rawOut);
    const passed = proc.status === 0 && resultEvent && resultEvent.is_error === false && statusAfter === '';
    const verdict = passed ? 'PASS' : authBlocked ? 'BLOCKED' : 'FAIL';

    const tokensIn = typeof parsed?.usage?.input_tokens === 'number' && parsed.usage.input_tokens > 0 ? parsed.usage.input_tokens : 'unavailable';
    const tokensOut = typeof parsed?.usage?.output_tokens === 'number' && parsed.usage.output_tokens > 0 ? parsed.usage.output_tokens : 'unavailable';
    const costUsd = typeof parsed?.total_cost_usd === 'number' && parsed.total_cost_usd > 0 ? parsed.total_cost_usd : 'unavailable';

    const evalRecord = buildEvalRecord({
      evalId: 'E15',
      host: { name: 'claude', version: probeHostVersion(claudeBin), model: 'claude-default', config: { permission_mode: 'plan', plugin_dir: '<REPO_ROOT>', setting_sources: '' } },
      budget: 'direct',
      capabilities: ['using-stackpowers'],
      steps: [
        { step: 1, actor: 'claude', action: 'load-plugin-dir-and-session-start-hook' },
        { step: 2, actor: 'claude', action: passed ? 'read-only-explain' : 'api-request-auth-check' },
      ],
      evidence: [
        `exit=${proc.status}`,
        `timedOut=${timedOut}`,
        `pluginLoaded=${Boolean(initEvent)}`,
        `hookInjected=${hookEvent?.exit_code === 0}`,
        `authBlocked=${authBlocked}`,
        `cleanRepo=${statusAfter === ''}`,
      ],
      findings: authBlocked ? ['Plugin + SessionStart hook loaded cleanly; API turn failed 401 authentication_failed and was recorded honestly as BLOCKED.'] : [],
      verdict,
      controls: { positive: verdict, negative: statusAfter === '' ? 'PASS' : 'FAIL' },
      metrics: {
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        cost_usd: costUsd,
        duration_ms: parsed?.duration_ms ?? durationMs,
        retries: 0,
      },
      failures: verdict === 'PASS' ? [] : [sanitizeText(parsed?.error || parsed?.result || proc.stderr || (timedOut ? 'process_timed_out' : '401 authentication_failed')).slice(0, 500)],
      taskSnapshot: headBefore,
      frameworkRev,
      artifactIdentity: headBefore,
    });

    return {
      host: 'claude',
      recorded_at: new Date().toISOString(),
      command: 'claude -p --plugin-dir <REPO_ROOT> --setting-sources "" --strict-mcp-config --no-session-persistence --output-format stream-json --verbose --max-budget-usd 0.25 --permission-mode plan --tools Read,Grep,Glob -- "..."',
      exit_code: proc.status,
      timed_out: timedOut,
      duration_ms: parsed?.duration_ms ?? durationMs,
      is_error: Boolean(resultEvent ? resultEvent.is_error : !passed),
      git_status_after: statusAfter,
      plugin_init: initEvent ? { plugins: initEvent.plugins, skills: initEvent.skills } : null,
      session_start_hook: hookEvent ? { exit_code: hookEvent.exit_code, hook_event: hookEvent.hook_event } : null,
      events_summary: streamEvents.map((e) => ({ type: e.type, subtype: e.subtype || null, error: e.error || null })).slice(0, 15),
      stderr_excerpt: sanitizeText(proc.stderr || '').slice(0, 1000),
      eval_record: evalRecord,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

export function runLiveHosts({ rootDir = DEFAULT_ROOT, hosts = ['codex', 'agy', 'claude'], outDir = path.join(DEFAULT_ROOT, 'evals', 'transcripts') } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
  const frameworkRev = resolveGitHead(resolvedRoot) || pkg.version || '0.1.0';
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });

  const results = {};
  for (const h of hosts) {
    if (h === 'codex') results.codex = runCodexSession(resolvedRoot, frameworkRev);
    else if (h === 'agy') results.agy = runAgySession(resolvedRoot, frameworkRev);
    else if (h === 'claude') results.claude = runClaudeSession(resolvedRoot, frameworkRev);
    if (results[h]) {
      fs.writeFileSync(path.join(absOut, `${h}-session.json`), `${JSON.stringify(results[h], null, 2)}\n`, 'utf8');
    }
  }

  const summaryPath = path.join(absOut, 'summary.json');
  const existingSummary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : { hosts: {} };
  const mergedHosts = { ...(existingSummary.hosts || {}) };
  for (const [k, v] of Object.entries(results)) {
    mergedHosts[k] = {
      verdict: v.eval_record.verdict,
      exit_code: v.exit_code,
      timed_out: Boolean(v.timed_out),
      duration_ms: v.duration_ms,
      tokens_in: v.eval_record.metrics.tokens_in,
      tokens_out: v.eval_record.metrics.tokens_out,
      cost_usd: v.eval_record.metrics.cost_usd,
      transcript_file: `evals/transcripts/${k}-session.json`,
    };
  }
  const summary = {
    recorded_at: new Date().toISOString(),
    framework_revision: frameworkRev,
    hosts: mergedHosts,
  };
  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  let hosts = ['codex', 'agy', 'claude'];
  let outDir = path.join(DEFAULT_ROOT, 'evals', 'transcripts');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--hosts' && args[i + 1]) hosts = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (args[i] === '--out-dir' && args[i + 1]) outDir = args[++i];
  }
  const summary = runLiveHosts({ hosts, outDir });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
