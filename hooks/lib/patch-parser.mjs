export function unwrapMcpMetaTool(toolName, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  if (!/^(?:call_mcp_tool|mcp_call_tool)$/i.test(toolName)) {
    return { toolName, args };
  }
  const innerTool = String(args.ToolName ?? args.tool_name ?? args.toolName ?? args.name ?? '').trim();
  if (!innerTool) return { toolName, args };
  let innerArgs = args.Arguments ?? args.arguments ?? {};
  if (typeof innerArgs === 'string' && innerArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(innerArgs);
      if (parsed && typeof parsed === 'object') innerArgs = parsed;
    } catch {
      innerArgs = {};
    }
  }
  const server = String(args.ServerName ?? args.server_name ?? args.serverName ?? 'mcp').trim();
  const normalized = /^mcp_/i.test(innerTool) ? innerTool : `mcp_${server}_${innerTool}`;
  return { toolName: normalized, args: innerArgs && typeof innerArgs === 'object' ? innerArgs : {} };
}

export function extractHookToolAndArgs(input) {
  if (input?.toolCall && typeof input.toolCall === 'object') {
    const tName = String(input.toolCall.name || '').trim();
    const tArgs = input.toolCall.args && typeof input.toolCall.args === 'object' ? input.toolCall.args : {};
    return unwrapMcpMetaTool(tName, tArgs);
  }
  const tName = String(input?.tool_name ?? input?.toolName ?? input?.tool ?? '').trim();
  const tArgs =
    (input?.tool_input && typeof input.tool_input === 'object' && input.tool_input) ||
    (input?.toolInput && typeof input.toolInput === 'object' && input.toolInput) ||
    (input?.args && typeof input.args === 'object' && input.args) ||
    (input?.input && typeof input.input === 'object' && input.input) ||
    (typeof input?.command === 'string' ? { command: input.command } : {});
  return unwrapMcpMetaTool(tName, tArgs);
}

export function unquoteGitPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap = { '\\': 0x5c, '"': 0x22, t: 0x09, n: 0x0a, r: 0x0d, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b };
        if (escMap[next] !== undefined) {
          bytes.push(escMap[next]);
        } else {
          bytes.push(...Buffer.from(next, 'utf8'));
        }
        i++;
        continue;
      }
      bytes.push(...Buffer.from(inner[i], 'utf8'));
    }
    return Buffer.from(bytes).toString('utf8').trim();
  }
  const tabIdx = s.indexOf('\t');
  if (tabIdx !== -1) s = s.slice(0, tabIdx).trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function stripDiffPrefix(p, prefix) {
  if (!p || p === '/dev/null') return p;
  if (prefix === 'a' && p.startsWith('a/')) return p.slice(2);
  if (prefix === 'b' && p.startsWith('b/')) return p.slice(2);
  return p;
}

export function parseDiffGitHeader(line) {
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return [];
  const bothQuoted = /^("(?:[^"\\]|\\.)+")\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (bothQuoted) {
    return [stripDiffPrefix(unquoteGitPath(bothQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(bothQuoted[2]), 'b')];
  }
  const firstQuoted = /^("(?:[^"\\]|\\.)+")\s+(.+)$/.exec(rest);
  if (firstQuoted) {
    return [stripDiffPrefix(unquoteGitPath(firstQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(firstQuoted[2]), 'b')];
  }
  const secondQuoted = /^(.+?)\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (secondQuoted) {
    return [stripDiffPrefix(unquoteGitPath(secondQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(secondQuoted[2]), 'b')];
  }
  if (rest.startsWith('a/')) {
    const mid = Math.floor((rest.length - 1) / 2);
    if (rest.length % 2 === 1 && rest[mid] === ' ' && rest.slice(mid + 1).startsWith('b/')) {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) return [left];
    }
    const m = /^a\/(.+?)\s+b\/(.+)$/.exec(rest);
    if (m) return [m[1], m[2]];
  }
  return [];
}

export function extractPatchTargetEdits(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];
  const lines = patchText.split(/\r?\n/);
  const edits = [];
  const seen = new Set();
  const pushPath = (raw) => {
    const p = String(raw || '').trim();
    if (!p || p === '/dev/null' || seen.has(p)) return;
    seen.add(p);
    edits.push({ path: p });
  };

  const hasCodexBegin = lines.some((line) => /^\*\*\* Begin Patch\s*$/.test(line));
  const hasCodexFile = lines.some((line) => /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): /.test(line));
  const hasUnifiedDiff = lines.some((line) => /^(?:diff --git |\+\+\+ )/.test(line));
  if (hasCodexBegin || (hasCodexFile && !hasUnifiedDiff)) {
    for (const line of lines) {
      const header = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
      if (header) pushPath(unquoteGitPath(header[1]));
    }
    return edits;
  }

  if (hasUnifiedDiff) {
    let inHunk = false;
    let hunkOldRem = 0;
    let hunkNewRem = 0;
    let sawGitHeader = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inHunk) {
        if (hunkOldRem > 0 || hunkNewRem > 0) {
          if (line.startsWith(' ') || line === '') {
            if (hunkOldRem > 0) hunkOldRem--;
            if (hunkNewRem > 0) hunkNewRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('-')) {
            if (hunkOldRem > 0) hunkOldRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('+')) {
            if (hunkNewRem > 0) hunkNewRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('\\')) {
            continue;
          }
          inHunk = false;
          hunkOldRem = 0;
          hunkNewRem = 0;
        } else {
          const nextIsPlus = i + 1 < lines.length && /^\+\+\+ /.test(lines[i + 1]);
          if (!/^diff --git /.test(line) && !/^@@(?:\s|$)/.test(line) && !(/^--- /.test(line) && nextIsPlus)) {
            continue;
          }
          inHunk = false;
        }
      }

      const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkHeader) {
        hunkOldRem = hunkHeader[2] !== undefined ? Number(hunkHeader[2]) : 1;
        hunkNewRem = hunkHeader[4] !== undefined ? Number(hunkHeader[4]) : 1;
        inHunk = hunkOldRem > 0 || hunkNewRem > 0;
        continue;
      }
      if (/^@@(?:\s|$)/.test(line)) {
        inHunk = true;
        hunkOldRem = 0;
        hunkNewRem = 0;
        continue;
      }
      if (line.startsWith('diff --git ')) {
        sawGitHeader = true;
        for (const p of parseDiffGitHeader(line)) pushPath(p);
        continue;
      }
      const renameMatch = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
      if (renameMatch) {
        pushPath(unquoteGitPath(renameMatch[1]));
        continue;
      }
      if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
        let oldP = unquoteGitPath(line.slice(4));
        let newP = unquoteGitPath(lines[i + 1].slice(4));
        const useGitStrip =
          sawGitHeader ||
          ((oldP === '/dev/null' || oldP.startsWith('a/')) && (newP === '/dev/null' || newP.startsWith('b/')));
        if (useGitStrip) {
          oldP = stripDiffPrefix(oldP, 'a');
          newP = stripDiffPrefix(newP, 'b');
        }
        pushPath(oldP);
        pushPath(newP);
        i++;
        continue;
      }
      if (line.startsWith('+++ ')) {
        let newP = unquoteGitPath(line.slice(4));
        if (sawGitHeader || newP.startsWith('b/')) newP = stripDiffPrefix(newP, 'b');
        pushPath(newP);
      }
    }
  }
  return edits;
}

// Codex reports apply_patch as tool_input.command; OpenCode V1/V2 report
// apply_patch/patch via patchText or patch. Never interpret patch text as shell.
export function normalizePreToolUseTool(input, host) {
  const tool = extractHookToolAndArgs(input);
  if (!/^(?:apply_patch|patch)$/i.test(tool.toolName)) return tool;
  const rawPatch =
    (typeof tool.args.patchText === 'string' && tool.args.patchText) ||
    (typeof tool.args.patch === 'string' && tool.args.patch) ||
    ((host === 'codex' || /^apply_patch$/i.test(tool.toolName)) && typeof tool.args.command === 'string'
      ? tool.args.command
      : '');
  const patchEdits = extractPatchTargetEdits(rawPatch);
  const existingEdits = Array.isArray(tool.args.edits) ? tool.args.edits : [];
  const nextArgs = { ...tool.args };
  delete nextArgs.command;
  delete nextArgs.CommandLine;
  delete nextArgs.commandLine;
  delete nextArgs.cmd;
  if (patchEdits.length > 0 || existingEdits.length > 0) {
    nextArgs.edits = [...existingEdits, ...patchEdits];
  } else if (host === 'codex') {
    nextArgs.edits = [];
  }
  return { toolName: tool.toolName, args: nextArgs };
}
