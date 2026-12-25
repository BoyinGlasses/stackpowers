export function maskLineForMutation(line, { isPy = false, isGo = false, isRust = false, inBlockComment = false } = {}) {
  const noComments = [];
  const codeOnly = [];
  let inBlock = inBlockComment;
  let quote = null;
  let inRegex = false;
  let inRegexClass = false;
  let i = 0;

  const prevNonSpaceCode = () => {
    for (let j = codeOnly.length - 1; j >= 0; j--) {
      if (!/\s/.test(codeOnly[j])) return codeOnly[j];
    }
    return '';
  };

  while (i < line.length) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (inBlock) {
      if (ch === '*' && next === '/') {
        noComments.push(' ', ' ');
        codeOnly.push(' ', ' ');
        inBlock = false;
        i += 2;
      } else {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      continue;
    }

    if (quote) {
      noComments.push(ch);
      codeOnly.push(' ');
      if (ch === '\\' && !(isGo && quote === '`') && i + 1 < line.length) {
        noComments.push(next);
        codeOnly.push(' ');
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (inRegex) {
      noComments.push(ch);
      codeOnly.push(' ');
      if (ch === '\\' && i + 1 < line.length) {
        noComments.push(next);
        codeOnly.push(' ');
        i += 2;
        continue;
      }
      if (ch === '[') {
        inRegexClass = true;
      } else if (ch === ']') {
        inRegexClass = false;
      } else if (ch === '/' && !inRegexClass) {
        inRegex = false;
      }
      i++;
      continue;
    }

    // Line comments
    if (isPy && ch === '#') {
      while (i < line.length) {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      break;
    }
    if (!isPy && ch === '/' && next === '/') {
      while (i < line.length) {
        noComments.push(' ');
        codeOnly.push(' ');
        i++;
      }
      break;
    }

    // Block comments
    if (!isPy && ch === '/' && next === '*') {
      noComments.push(' ', ' ');
      codeOnly.push(' ', ' ');
      inBlock = true;
      i += 2;
      continue;
    }

    // String / char literals
    if (ch === '"' || ch === "'" || (!isPy && ch === '`')) {
      if (isRust && ch === "'") {
        // Distinguish Rust char literal ('a', '\n') from lifetime annotation ('a, 'static)
        const charLit = line.slice(i).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/);
        if (charLit) {
          for (let k = 0; k < charLit[0].length; k++) {
            noComments.push(line[i + k]);
            codeOnly.push(' ');
          }
          i += charLit[0].length;
          continue;
        }
        noComments.push(ch);
        codeOnly.push(ch);
        i++;
        continue;
      }
      quote = ch;
      noComments.push(ch);
      codeOnly.push(' ');
      i++;
      continue;
    }

    // JS/TS regex literal (only when preceded by operator/delimiter/start and closed on same line)
    if (!isPy && !isGo && !isRust && ch === '/') {
      const prev = prevNonSpaceCode();
      const canStartRegex =
        prev === '' ||
        '=([,:!?&|{};~+-*%^<>'.includes(prev) ||
        /\b(?:return|case|typeof|void|in|of|throw|new)\s*$/.test(codeOnly.join(''));
      if (canStartRegex) {
        let closeIdx = -1;
        let cls = false;
        for (let k = i + 1; k < line.length; k++) {
          if (line[k] === '\\') {
            k++;
            continue;
          }
          if (line[k] === '[') cls = true;
          else if (line[k] === ']') cls = false;
          else if (line[k] === '/' && !cls) {
            closeIdx = k;
            break;
          }
        }
        if (closeIdx !== -1) {
          inRegex = true;
          inRegexClass = false;
          noComments.push(ch);
          codeOnly.push(' ');
          i++;
          continue;
        }
      }
    }

    noComments.push(ch);
    codeOnly.push(ch);
    i++;
  }

  return {
    noComments: noComments.join(''),
    codeOnly: codeOnly.join(''),
    endInBlockComment: inBlock,
  };
}

export function mutateProductContent(content, filePath = '', hunks = []) {
  const lines = content.split(/\r?\n/);
  const isPy = /\.py$/i.test(filePath);
  const isGo = /\.go$/i.test(filePath);
  const isRust = /\.rs$/i.test(filePath);

  const hunkLines = new Set();
  for (const h of Array.isArray(hunks) ? hunks : []) {
    if (Array.isArray(h?.modifiedNewLines)) {
      for (const ln of h.modifiedNewLines) {
        if (Number.isInteger(ln) && ln >= 1 && ln <= lines.length) hunkLines.add(ln - 1);
      }
    }
  }

  // Precompute per-line comment/string masks so block comments stay tracked accurately across lines
  const maskedLines = [];
  let inBlockComment = false;
  for (const line of lines) {
    const masked = maskLineForMutation(line, { isPy, isGo, isRust, inBlockComment });
    maskedLines.push(masked);
    inBlockComment = masked.endInBlockComment;
  }

  const replacements = [
    ...(isPy
      ? [[/\braise\s+\w+(?:\([^)]*\))?/, 'pass', 'deny-neutralize', true]]
      : isGo
        ? [[/\bhttp\.Status(?:Unauthorized|Forbidden)\b/, 'http.StatusOK', 'deny-neutralize', false]]
        : isRust
          ? [[/\breturn\s+Err\s*\([^)]+\)/, '()', 'deny-neutralize', true]]
          : [[/\bthrow\s+new\s+\w+\([^)]*\)/, 'void 0', 'deny-neutralize', true]]),
    [/\breturn\s+true\b/, 'return false', 'logic-flip', false],
    [/\breturn\s+false\b/, 'return true', 'deny-neutralize', false],
    ...(isPy
      ? [
          [/\breturn\s+True\b/, 'return False', 'logic-flip', false],
          [/\breturn\s+False\b/, 'return True', 'deny-neutralize', false],
        ]
      : []),
    [/===/, '!==', 'logic-flip', false],
    [/!==/, '===', 'logic-flip', false],
    [/==/, '!=', 'logic-flip', false],
    [/!=/, '==', 'logic-flip', false],
    [/>=/, '<', 'logic-flip', false],
    [/<=/, '>', 'logic-flip', false],
    [/\+\+/, '--', 'logic-flip', false],
    [/\+=/, '-=', 'logic-flip', false],
    [/(?<!\+)\+(?![+=])/, '-', 'logic-flip', false],
    [/(?:(?<=[\w)\]]\s+)(?<!\*)\*(?!\*)(?=\s+[\w(\[])|(?<=[\w)\]])(?<!\*)\*(?!\*)(?=[\w(\[]))/, '/', 'logic-flip', false],
    [/\b(\d+\.\d+)\b/, (_, f) => String(Number(f) + 97.5), 'logic-flip', false],
    [/\breturn\s+(['"`])([^'"`]+)\1/, (_, q) => `return ${q}__sp_fault_probe__${q}`, 'logic-flip', true],
    [/\breturn\s+(\d+)\b/, (_, n) => `return ${Number(n) + 997}`, 'logic-flip', false],
    ...(!isRust
      ? [
          [
            /\breturn\s+([A-Za-z_$][\w$]*)\s*([;}]|$)/,
            (_, _id, tail) => (isPy ? 'return None' : isGo ? `return nil${tail}` : `return null${tail}`),
            'logic-flip',
            false,
          ],
        ]
      : []),
  ];

  const collectForIndices = (indices) => {
    const out = [];
    for (const idx of indices) {
      const line = lines[idx];
      const { noComments, codeOnly } = maskedLines[idx];
      const trimmed = noComments.trim();
      if (!trimmed || /^(?:import|from|package|use\s+|export\s+\{)/.test(trimmed)) {
        continue;
      }
      for (const [pattern, replacement, tag, allowInString] of replacements) {
        const searchStr = allowInString ? noComments : codeOnly;
        const match = pattern.exec(searchStr);
        if (match) {
          const replacementText = typeof replacement === 'function' ? replacement(...match) : replacement;
          const mutatedLine = line.slice(0, match.index) + replacementText + line.slice(match.index + match[0].length);
          if (mutatedLine !== line) {
            const nextLines = [...lines];
            nextLines[idx] = mutatedLine;
            out.push({ line: idx + 1, tag, mutatedContent: nextLines.join('\n') });
            break;
          }
        }
      }
      if (out.length >= 4) break;
    }
    return out;
  };

  if (hunkLines.size > 0) {
    const orderedHunkIdx = [...hunkLines].sort((a, b) => a - b);
    const hunkVariants = collectForIndices(orderedHunkIdx);
    if (hunkVariants.length > 0) return hunkVariants;
  }

  return collectForIndices(lines.map((_, idx) => idx));
}
