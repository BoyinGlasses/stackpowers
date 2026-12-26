#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_EXAMPLES, DEFAULT_ROOT, FUTURE_COMMANDS, ReportedUsageError,
  emit, emitCommandHelp, parseArgs, usageText,
} from '../tools/lib/cli/helpers.mjs';
import { handleCoreCommand } from '../tools/lib/cli/core-commands.mjs';
import { handleVerifyCommand } from '../tools/lib/cli/verify-commands.mjs';
import { handleContextCommand } from '../tools/lib/cli/context-commands.mjs';
import { handleOpsCommand } from '../tools/lib/cli/ops-commands.mjs';
import { handleSwarmCommand } from '../tools/lib/cli/swarm-command.mjs';
import { handlePlanCommand } from '../tools/lib/cli/plan-command.mjs';
import { handleArenaCommand } from '../tools/lib/cli/arena-command.mjs';
import { handleLearnCommand } from '../tools/lib/cli/learn-command.mjs';

const __filename = fileURLToPath(import.meta.url);
const CLI_PATH = path.resolve(__filename);

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const jsonMode = Boolean(flags.json);
  const dryRun = Boolean(flags['dry-run']);
  const cmd = positionals[0];
  const sub = positionals[1];

  if (flags.help && !cmd) {
    emit({ ok: true, usage: usageText() }, jsonMode, [usageText()]);
    return 0;
  }
  if (flags.version && !cmd) {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'package.json'), 'utf8'));
    emit({ ok: true, name, version }, jsonMode, [`${name} ${version}`]);
    return 0;
  }
  if (flags.help && cmd && COMMAND_EXAMPLES[cmd]) {
    return emitCommandHelp(cmd, jsonMode);
  }
  if (!cmd) {
    emit({ ok: false, error: 'Missing command', usage: usageText() }, jsonMode, [usageText()]);
    return 2;
  }
  if (FUTURE_COMMANDS.has(cmd)) {
    const payload = {
      ok: false,
      status: 'UNIMPLEMENTED',
      command: cmd,
      message: `Command "${cmd}" is reserved for a later milestone (M2-M5) and is not implemented in M1.`,
    };
    emit(payload, jsonMode, [`[UNIMPLEMENTED] ${payload.message}`]);
    return 2;
  }

  const ctx = { cmd, sub, flags, jsonMode, dryRun, cliPath: CLI_PATH };
  try {
    for (const handler of [
      handleCoreCommand,
      handleVerifyCommand,
      handleContextCommand,
      handleOpsCommand,
      handleSwarmCommand,
      handlePlanCommand,
      handleArenaCommand,
      handleLearnCommand,
    ]) {
      const code = await handler(ctx);
      if (code !== undefined) return code;
    }
    emit({ ok: false, error: `Unknown command: ${cmd}` }, jsonMode, [`Unknown command: ${cmd}`, usageText()]);
    return 2;
  } catch (err) {
    if (err instanceof ReportedUsageError) return 2;
    emit({ ok: false, exitCode: 2, error: err.message }, jsonMode, [`Error: ${err.message}`]);
    return 2;
  }
}

// Let Node flush pending output, including slow pipes, before exiting.
process.exitCode = await main();
