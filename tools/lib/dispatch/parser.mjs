export const REVIEW_LENS = /^(?:#{1,6}\s+)?(?:correctness|scope integrity|verification gap|intent alignment|(?:regression & )?blast radius|security|performance|architecture|simplicity)(?: lens)?(?:\s*[:=–—-]\s*(.*))?$/i;

export function isStandaloneVerdictJson(body) {
  try {
    const parsed = JSON.parse(String(body || '').trim());
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof parsed.verdict === 'string' &&
        ['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(parsed.verdict.trim().toUpperCase()),
    );
  } catch {
    return false;
  }
}

export function stripReviewNonDecisionRegions(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  let fence = '';
  let fenceInfo = '';
  let fenceLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (fence) {
      if (line === fence) {
        const body = fenceLines.join('\n');
        const lang = fenceInfo.trim().toLowerCase();
        if ((!lang || lang === 'json') && isStandaloneVerdictJson(body)) {
          out.push(body);
        }
        fence = '';
        fenceInfo = '';
        fenceLines = [];
      } else {
        fenceLines.push(rawLine);
      }
      continue;
    }
    if (line.startsWith('>')) continue;
    const opening = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (opening) {
      fence = opening[1];
      fenceInfo = opening[2] || '';
      fenceLines = [];
      continue;
    }
    out.push(rawLine.replace(/`[^`]*`/g, ''));
  }

  if (fence) {
    out.push(fenceLines.join('\n'));
  }
  return out.join('\n');
}

export function isCleanBlockerNegation(statement, labelMatch) {
  const prefix = statement.slice(0, labelMatch.index);
  const tail = labelMatch[1].trim();
  if (/(?:^|[\s(,;–—-])(?:no|zero|0|without|not\s+a)\s+$/i.test(prefix)) {
    return !/^(?:FAIL|BLOCKED|INCONCLUSIVE)\b/i.test(tail);
  }
  if (/^(?:none|n\/a|nil|null|0|\[\s*\]|no\s+blockers?(?:\s+found)?)\.?$/i.test(tail)) {
    return true;
  }
  if (
    /^(?:none|n\/a|0|\[\s*\])(?:\s*[—–:,(-].*)$/i.test(tail) &&
    !/\b(?:except|but|however|fail(?:ed|s|ing)?|broken|missing|bug|issue|error|blocked)\b/i.test(tail)
  ) {
    return true;
  }
  return false;
}

export function hasNegativeReview(text) {
  let fence = '';
  let pendingLens = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (fence) {
      if (line === fence) fence = '';
      continue;
    }
    if (line.startsWith('>')) continue;
    const opening = line.match(/^(?:`{3,}|~{3,})/);
    if (opening) {
      fence = opening[0];
      continue;
    }

    // A named lens can put its verdict on the label or the next line.
    const plain = line.replace(/^(?:[-+*]|\d+[.)])\s+/, '').replace(/[*_]/g, '').trim();
    const lens = plain.match(REVIEW_LENS);
    const lensStatus = lens?.[1] ?? (pendingLens ? plain : '');
    if (/^(?:FAIL|BLOCKED|INCONCLUSIVE)\b/i.test(lensStatus)) return true;
    if (plain) pendingLens = Boolean(lens && !lens[1]);

    const statement = plain.replace(/`/g, '').trim();
    if (/^(?:#{1,6}\s+.*?[:=–—-]\s*)?(?:FAIL|BLOCKED|INCONCLUSIVE)(?:$|\s*[:;.=–—-])/i.test(statement)) return true;
    const label = statement.match(/(?:\bblockers?\s*[:=–—-]|\[blockers?\])(.*)$/i);
    if (label && !isCleanBlockerNegation(statement, label)) return true;
  }
  return Boolean(fence); // Never approve a marker inside an unfinished sample.
}

export function unescapeJsonUnicode(text) {
  return String(text || '').replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function conflictingApproval(raw, decision, preface, decisionSource = raw) {
  // JSON.parse keeps only the last duplicate key. Count declarations in the
  // terminal decision (including escaped field names) and check non-quoted preface separately.
  const decodedDecision = unescapeJsonUnicode(decisionSource);
  const decisionVerdicts = decodedDecision.match(/"verdict"\s*:|\bVERDICT\s*[:=]/gi) || [];
  const decisionBlockers = decodedDecision.match(/"blockers?"\s*:/gi) || [];
  if (decisionVerdicts.length !== 1 || decisionBlockers.length !== Number(Object.hasOwn(decision, 'blockers'))) {
    return true;
  }
  if (preface) {
    const cleanedPreface = unescapeJsonUnicode(stripReviewNonDecisionRegions(preface));
    if (/"verdict"\s*:|\bVERDICT\s*[:=]|"blockers?"\s*:/i.test(cleanedPreface)) {
      return true;
    }
  }
  return hasNegativeReview(preface) || (typeof decision.summary === 'string' && hasNegativeReview(decision.summary));
}

export function parseReviewVerdictFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { verdict: 'INCONCLUSIVE', blockers: [], summary: 'Empty reviewer output' };

  // The review brief asks for a terminal JSON decision. Keep standalone
  // legacy markers, but never approve quoted, ambiguous or partial output.
  const unknown = { verdict: 'INCONCLUSIVE', blockers: [], summary: raw.slice(0, 300) };
  const marker = raw.match(/(?:^|\n)[ \t]*VERDICT[ \t]*[:=][ \t]*(PASS|FAIL|INCONCLUSIVE|BLOCKED)$/i);
  let decision;
  let preface = '';
  let decisionSource = raw;
  if (marker) {
    preface = raw.slice(0, marker.index);
    decisionSource = marker[0];
    decision = { verdict: marker[1] };
  } else {
    // A preceding code sample is not part of the terminal decision.
    const fence = raw.match(/(?:^|\n)[ \t]*```(?:json)?\s*(\{(?:(?!\n[ \t]*```)[\s\S])*\})\s*```$/i);
    try {
      if (fence) {
        preface = raw.slice(0, fence.index);
        decisionSource = fence[1];
      }
      decision = JSON.parse(fence ? fence[1] : raw);
    } catch {
      return unknown;
    }
  }
  if (typeof decision?.verdict !== 'string') return unknown;
  const verdict = decision.verdict.trim().toUpperCase();
  if (!['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(verdict)) return unknown;
  const { blockers = [], summary } = decision;
  if (verdict === 'PASS') {
    if (!Array.isArray(blockers) || blockers.length || conflictingApproval(raw, decision, preface, decisionSource)) {
      return { ...unknown, blockers: Array.isArray(blockers) ? blockers : [] };
    }
  }
  return {
    verdict,
    blockers: Array.isArray(blockers) ? blockers : [],
    summary: typeof summary === 'string' ? summary : unknown.summary,
  };
}
