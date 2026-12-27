export function foldDiacritics(str) {
  const s = String(str || '');
  if (!/[^\x00-\x7f]/.test(s)) return s.toLowerCase();
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

let cachedFastRouteRegexes = null;
let cachedHeavyRouteRegexes = null;

function getFastRouteRegexes() {
  if (cachedFastRouteRegexes) return cachedFastRouteRegexes;
  const MUTATING_VERB_SRC =
    'fix|implement|add|change|edit|refactor|build|write|update|patch|modify|create|remove|delete|merge|deploy|push|ship';
  cachedFastRouteRegexes = {
    readOnlyExplainStart:
      /^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|tell\s+me)\s+)*(?:explain|analyze|analyse|why|how|what\s+(?:does|is|are|did|causes?|happens?|happened)|where\s+(?:is|are|does)|trace|describe|summarize|walk\s+(?:me\s+)?through)\b/,
    viExplainStart:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi)|cho\s+(?:minh|toi)\s+hoi)\s+)*(?:giai\s+thich|phan\s+tich|mo\s+ta|tom\s+tat|tai\s+sao|vi\s+sao)\b/,
    isReviewRequest:
      /\b(?:review\s+(?:and\s+explain\b|(?:this|these|that|those|the|my|our|a|an|some|all|eval|pr|diff|code|changes?)\b)|audit\s+(?:this|these|that|those|the|my|our|a|an|some|all|pr|diff|code|changes?)\b)/,
    viReviewRequest:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi))\s+)*(?:danh\s+gia|kiem\s+duyet|nhan\s+xet)\b|\b(?:danh\s+gia|kiem\s+duyet)\s+(?:code|pr|diff|thay\s+doi|ban\s+va|nhanh|chuc\s+nang|file|du\s+an|doan\s+code|ham|nay)\b/,
    PLAN_LEAD_RE:
      /^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|help\s+me(?:\s+to)?)\s+)*(?:(?:draft|create|write|make|prepare|outline|propose|produce|design|put\s+together|come\s+up\s+with)\s+(?:a|an|the|our|my)?\s*(?:[a-z0-9_-]+\s+){0,3}plan\b|plan\s+(?:out\s+)?(?:how\s+to\b|(?:the|a|an|our|my)\b))/,
    viPlanLead:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi)|minh\s+(?:dang\s+)?muon|toi\s+muon)\s+)*(?:(?:lap|len|viet|tao|de\s+xuat)\s+ke\s+hoach|ke\s+hoach\s+(?:trien\s+khai|thiet\s+ke|thuc\s+hien|cho|ve))\b/,
    viReadOnlyProhibition:
      /\b(?:khong|chua|dung)\s+(?:duoc\s+)?(?:sua|chinh\s+sua|thay\s+doi|ghi|tao|xoa|viet)\s+(?:code|file|tap\s+tin|repo|ma\s+nguon)\b|\bchi\s+doc\b/,
    MUTATING_ACTION_1_RE: new RegExp(
      String.raw`\b(?:and|then|also|but|yet|instead)\s+(?:(?:please|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
    ),
    MUTATING_ACTION_2_RE: new RegExp(
      String.raw`(?:^|[,;.:\n!?—–]|\s+[-–—]+\s+)\s*(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
    ),
  };
  return cachedFastRouteRegexes;
}

export function getHeavyRouteRegexes() {
  if (cachedHeavyRouteRegexes) return cachedHeavyRouteRegexes;

  const SCOPE_NOUN_MOD_SRC =
    '(?:(?:any|all|the|this|existing)\\s+)?(?:(?:source\\s+code|existing\\s+code|code|files?|repo|repository|source)\\s+)?';
  const POST_NEG_ADV_SRC =
    '(?:(?:ever|simply|just|even|actually|directly|really|at\\s+all)\\s+)*';
  const HOST_AGENT_NAME_SRC =
    '(?:claude(?:\\s+code)?|codex|agy|antigravity|opencode|cursor)';
  const AGENT_SUBJECT_SRC =
    '(?:you|the\\s+agent|agents?|the\\s+assistant|the\\s+model|stackpowers)';
  const SINGLE_ALLOW_SUBJECT_SRC =
    `(?:any(?:one)?|anybody|us|me|${AGENT_SUBJECT_SRC}|${HOST_AGENT_NAME_SRC})`;
  const COORD_ALLOW_SUBJECT_SRC =
    `(?:${SINGLE_ALLOW_SUBJECT_SRC}(?:(?:\\s*,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)${SINGLE_ALLOW_SUBJECT_SRC}){0,3})`;
  const PRE_MODAL_ADV_SRC =
    '(?:(?:really|simply|just|actually|certainly|definitely|truly|strictly|explicitly|also|still|ever|at\\s+all)\\s+){0,2}';
  const NORMATIVE_HOST_WE_PROHIBITION_SRC =
    `(?:(?:${HOST_AGENT_NAME_SRC}|we)\\s+${PRE_MODAL_ADV_SRC}(?:(?:must|should|shall|will|may)(?:\\s+${PRE_MODAL_ADV_SRC}(?:not|never)|n't)|won't))`;
  const MODAL_AGENT_PROHIBITION_SRC =
    `(?:${AGENT_SUBJECT_SRC}\\s+${PRE_MODAL_ADV_SRC}(?:(?:must|should|shall|will|may|can)(?:\\s+${PRE_MODAL_ADV_SRC}(?:not|never)|n't)|cannot|can't|won't)|${NORMATIVE_HOST_WE_PROHIBITION_SRC})`;
  const UNCONDITIONAL_PROHIBITION_LEADER_SRC =
    `(?:${MODAL_AGENT_PROHIBITION_SRC}|without|no|refusing(?:\\s+to)?|forbidding|prohibiting|disallowing|refraining\\s+from|avoiding)`;
  const SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC =
    `(?:(?:do\\s+not|don't|dont|never)\\s+${POST_NEG_ADV_SRC}(?:allow|permit|let)(?:\\s+${COORD_ALLOW_SUBJECT_SRC}(?:\\s+to)?)?|do\\s+not|don't|dont|never|refuse(?:\\s+to)?|forbid|prohibit|disallow|refrain\\s+from|avoid)`;
  const IMPERATIVE_LEADER_PREFIX_SRC =
    `(?:(?:(?:^|[,;:.\\n!?()\\[\\]{}|>—–"'\`]|\\s+-+\\s+|\\s+\\/|\\/(?=\\s))\\s*(?:(?:and|or|but|then|so|yet|instead)\\s+)?|\\b(?:and|or|but|then|so|yet|instead)\\s+)(?:(?:also|please|kindly|just|simply|only|now|still)\\s+){0,4}(?:${AGENT_SUBJECT_SRC}\\s+)?|\\b${AGENT_SUBJECT_SRC}\\s+)`;
  const STRICT_PROHIBITION_LEADER_SRC =
    `(?:${UNCONDITIONAL_PROHIBITION_LEADER_SRC}|${SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC})`;
  const GUARDED_STRICT_PROHIBITION_LEADER_SRC =
    `(?:\\b${UNCONDITIONAL_PROHIBITION_LEADER_SRC}|${IMPERATIVE_LEADER_PREFIX_SRC}${SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC})`;
  const FULL_NEGATION_LEADER_SRC = `(?:${STRICT_PROHIBITION_LEADER_SRC}|not)`;
  const MOD_FORBIDDEN_VERB_SRC =
    '(?:fix(?:ing|ed|es)?|implement(?:ing|ed|s)?|add(?:ing|ed|s)?|chang(?:e|ing|ed|es)|edit(?:ing|ed|s)?|refactor(?:ing|ed|s)?|build(?:ing|s)?|writ(?:e|ing|es)|updat(?:e|ing|ed|es)|patch(?:ing|ed|es)?|modif(?:y|ying|ied|ies)|creat(?:e|ing|ed|es)|remov(?:e|ing|ed|es)|delet(?:e|ing|ed|es)|merg(?:e|ing|ed|es)|deploy(?:ing|ed|s)?|push(?:ing|ed|es)?|ship(?:ping|ped|s)?|touch(?:ing|ed|es)?|overwrit(?:e|ing|es)|rebas(?:e|ing|ed|es)|squash(?:ing|ed|es)?|simplif(?:y|ying|ied|ies)|clean(?:ing|ed|s)?|restructur(?:e|ing|ed|es)|renam(?:e|ing|ed|es)|extract(?:ing|ed|s)?|explain(?:ing|ed|s)?|review(?:ing|ed|s)?|audit(?:ing|ed|s)?|check(?:ing|ed|s)?|inspect(?:ing|ed|s)?|analy[sz](?:e|ing|ed|es)|describ(?:e|ing|ed|es)|summariz(?:e|ing|ed|es)|verif(?:y|ying|ied|ies)|please|kindly|just|now|simply|only|also|then|auto[- ]?merg(?:e|ing))';
  const CALL_ARGS_PAREN_SRC = '\\([^()\\n]{0,40}(?:\\([^()\\n]{0,40}\\)[^()\\n]{0,40}){0,3}\\)';
  const NON_VERB_MOD_SRC = `(?!(?:${MOD_FORBIDDEN_VERB_SRC})\\b)[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?`;
  const MOD_SEP_SRC = '(?:\\s*,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)';
  const OBJ_MOD_PREFIX_SRC = `(?:[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?${MOD_SEP_SRC}(?:${NON_VERB_MOD_SRC}${MOD_SEP_SRC}){0,2}(?:${NON_VERB_MOD_SRC}\\s+)?|[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?\\s+)?`;
  const GENERIC_WRITE_OBJ_SRC =
    `(?:(?:(?:any|all|some|none)\\s+of\\s+(?:the\\s+|these\\s+|those\\s+)?)?(?:any\\s+|all\\s+|the\\s+|this\\s+|these\\s+|those\\s+|existing\\s+|other\\s+|unrelated\\s+)*(?:(?:codebase|dirs?|directories|repo|repository|disk|anything|everything|source|docs?|readme|${OBJ_MOD_PREFIX_SRC}(?:files?|tests?|code|config(?:uration)?|routes?|modules?|scripts?|functions?|lines?|schemas?|templates?|adapters?|helpers?|handlers?)|(?:[a-z]:[\\\\/])?[a-z0-9_.-]+(?:[\\\\/][a-z0-9_.-]*)+|(?:[a-z]:[\\\\/])?[a-z0-9_./-]+\\.[a-z0-9]{1,6}|\\.[a-z0-9][a-z0-9_.-]*)\\b|(?:[a-z]:(?:[\\\\/][a-z0-9_.-]*)*[\\\\/]|[a-z0-9_.-]+(?:[\\\\/][a-z0-9_.-]*)*[\\\\/])(?=$|[\\s,;.:\n!?—–)\\]])|"[^"\\n]+"|'[^'\\n]+'|` + '`[^`\\n]+`))';
  const CORE_WRITE_VERB_SRC =
    '(?:edit(?:ing)?|modif(?:y|ying)|chang(?:e|ing)|touch(?:ing)?|writ(?:e|ing))';
  const EXTENDED_MUTATE_VERB_SRC =
    '(?:updat(?:e|ing)|patch(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|refactor(?:ing)?|overwrit(?:e|ing))';
  const ALL_REPO_MUTATE_VERBS = `(?:${CORE_WRITE_VERB_SRC}|${EXTENDED_MUTATE_VERB_SRC})`;
  const SHIP_VERB_SRC =
    '(?:(?:auto[- ]?)?merg(?:e|ing)|deploy(?:ing)?|push(?:ing)?|ship(?:ping)?|rebas(?:e|ing)|squash(?:ing)?)';
  const REPO_OR_SHIP_VERB_SRC = `(?:${ALL_REPO_MUTATE_VERBS}|${SHIP_VERB_SRC})`;
  const COORD_VERB_CONJ_SRC = `(?:or|and(?:\\s+also)?)`;
  const COORD_V_SAFE_SEP_SRC = `(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+|\\s*\\/\\s*)${POST_NEG_ADV_SRC}`;
  const coordPrefix = (v) =>
    `(?:${v}${COORD_V_SAFE_SEP_SRC}|${v}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${v})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)${POST_NEG_ADV_SRC})`;
  const firstTargetInChain = (nonTarget, target, anyVerb) => {
    const oxTail = `(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)${POST_NEG_ADV_SRC}${anyVerb}\\b`;
    return `(?:${coordPrefix(nonTarget)})*(?:${target}\\b|${target}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${anyVerb})+${oxTail}|${nonTarget}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${nonTarget})*\\s*,\\s*${POST_NEG_ADV_SRC}${target}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${anyVerb})*${oxTail})`;
  };
  const COORD_REPO_MUTATE_PHRASE_SRC =
    `(?=(?:${SHIP_VERB_SRC}(?:\\s*,\\s*(?:${COORD_VERB_CONJ_SRC}\\s+)?|\\s+${COORD_VERB_CONJ_SRC}\\s+|\\s*\\/\\s*)${POST_NEG_ADV_SRC})*${ALL_REPO_MUTATE_VERBS}\\b)(?:${coordPrefix(REPO_OR_SHIP_VERB_SRC)})*${REPO_OR_SHIP_VERB_SRC}\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC}`;
  const COORD_OBJECTLESS_WRITE_PHRASE_SRC =
    `(?=${firstTargetInChain(SHIP_VERB_SRC, ALL_REPO_MUTATE_VERBS, REPO_OR_SHIP_VERB_SRC)})(?:${coordPrefix(REPO_OR_SHIP_VERB_SRC)})+${REPO_OR_SHIP_VERB_SRC}\\b`;
  const SINGLE_EXTENDED_MUTATE_PHRASE_SRC = `${EXTENDED_MUTATE_VERB_SRC}\\s+${GENERIC_WRITE_OBJ_SRC}`;
  const REPO_MUTATE_PHRASE_SRC =
    `(?:${COORD_REPO_MUTATE_PHRASE_SRC}|${SINGLE_EXTENDED_MUTATE_PHRASE_SRC})`;
  const OBJECTLESS_END_SRC =
    '(?=$|\\s*[,;:.!?()\\[\\]{}|>—–]|\\s+\\/|\\/(?=\\s)|\\s+(?:and|or|but|then|so|yet|instead|because|while|when|where|if|unless|also|either|anymore|again|today|here|there|during|before|after|until|without|via|for\\s+now|at\\s+all|on\\s+(?:disk|main|master|trunk|branch)|in\\s+(?:place|prod|production|review)|please|kindly|just|now|simply|only)\\b)';
  const OBJECTLESS_EXTENDED_MUTATE_SRC = `${EXTENDED_MUTATE_VERB_SRC}${OBJECTLESS_END_SRC}`;
  const OBJECTLESS_ALL_MUTATE_SRC = `${ALL_REPO_MUTATE_VERBS}${OBJECTLESS_END_SRC}`;
  const WRITE_TARGET_SRC =
    `(?:${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${OBJECTLESS_EXTENDED_MUTATE_SRC}|(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|chang(?:e|ing)|touch(?:ing)?)\\b)`;
  const COORD_PRE_MERGE_SRC =
    `(?:${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)|${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*${REPO_OR_SHIP_VERB_SRC})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+))*(?:${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*${REPO_OR_SHIP_VERB_SRC})+\\s*,\\s*)?`;
  const COORD_SHIP_PHRASE_SRC =
    `(?:${SHIP_VERB_SRC}(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)|${SHIP_VERB_SRC}(?:\\s*,\\s*${SHIP_VERB_SRC})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+))*${SHIP_VERB_SRC}\\b(?:\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC})?`;
  const MUTATE_OR_SHIP_TARGET_SRC =
    `(?:${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${COORD_SHIP_PHRASE_SRC}|${OBJECTLESS_EXTENDED_MUTATE_SRC}|(?:edits?|changes?|modifications?|edit(?:ing)?|modif(?:y|ying)|writ(?:e|ing)|chang(?:e|ing)|touch(?:ing)?)\\b(?:\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC})?)`;
  const ZERO_NOUN_SRC =
    '(?:(?:any|all|the|this|existing)\\s+)?(?:(?:source\\s+code|existing\\s+code|code|files?|repo|repository|source)\\s+)?(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|touch(?:ing)?)';
  const MUTATING_VERB_SRC =
    'fix|implement|add|change|edit|refactor|build|write|update|patch|modify|create|remove|delete|merge|deploy|push|ship';
  const REPORTING_VERB_SRC =
    '(?:responds?|responded|returns?|returned|yields?|yielded|produces?|produced|emits?|emitted|outputs?|shows?|showed|reports?|reported|contains?|contained|includes?|included|receives?|received|generates?|generated|logs?|logged|prints?|printed|finds?|found)';

  const MATRIX_BEFORE_REL_RE =
    /\b(?:ensure|make\s+sure|be\s+sure|guarantee|verify|confirm|require|request|insist|specify|state|note|remember|promise|check|expect|mean|ask|tell|warn)(?:s|ed|ing)?\s*$|\b(?:so|such|way|manner|mode)\s*$/i;
  const AGENT_SUBJECT_RE = new RegExp(`^\\s*(?:${AGENT_SUBJECT_SRC}|${NORMATIVE_HOST_WE_PROHIBITION_SRC})\\b`, 'i');
  const NON_DONOT_PROHIBITION_SRC =
    "(?:never|refus(?:e|ing)(?:\\s+to)?|forbid(?:ding)?|prohibit(?:ing)?|disallow(?:ing)?|refrain(?:ing)?\\s+from|avoid(?:ing)?|without|no\\s+(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|touch(?:ing)?)|mak(?:e|ing)\\s+zero|with\\s+zero|zero\\s+(?:edits?|changes?|modifications?)|leave\\s+(?:all\\s+|the\\s+|existing\\s+)?(?:files?|code|repo|repository|everything)\\s+untouched|read[- ]only)";
  const POLITE_FILLER_ADV_SRC = '(?:please|kindly|just|only|simply|now)';
  const REL_STOP_FILLER_SRC = `(?:(?:${POLITE_FILLER_ADV_SRC}|also)\\s+)*`;
  const PAREN_PROHIBITION_LEAD_SRC = `(?:(?:${POLITE_FILLER_ADV_SRC}(?:\\s*,)?\\s+){0,3}(?:do\\s+not|don't|dont|never|no|without|make\\s+zero|making\\s+zero|leave|forbid|forbidding|prohibit|prohibiting|disallow|disallowing|refuse|refusing|avoid|avoiding|refrain|refraining|read[- ]only|${MODAL_AGENT_PROHIBITION_SRC}|(?:${HOST_AGENT_NAME_SRC}|we)\\s+${PRE_MODAL_ADV_SRC}(?:must|should|shall|cannot|can't|do\\s+not|don't|dont|never))\\b)`;
  const REL_STOP_RE = new RegExp(
    String.raw`\b(?:when|where|while|if|unless|because|although|though)\b|__zero_obs__\s+(?:and|then|also|but|yet|instead)\b|\b(?:and|then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:${MUTATING_VERB_SRC}|explain|analyze|analyse|describe|summarize|review|audit|inspect|check|verify)|\b(?:and|or|then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:${NON_DONOT_PROHIBITION_SRC}|${AGENT_SUBJECT_SRC}\b|${NORMATIVE_HOST_WE_PROHIBITION_SRC}\b)|\b(?:then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:do\s+not|don't|dont|not)\b|\b(?:and|or)\s+${REL_STOP_FILLER_SRC}(?:do\s+not|don't|dont)\s+${POST_NEG_ADV_SRC}(?:(?:allow|permit|let)\b|(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?)\b|${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${SHIP_VERB_SRC}\b|${OBJECTLESS_ALL_MUTATE_SRC})`,
    'i',
  );
  const NEG_CUE_RE =
    /\b(?:do\s+not|don't|dont|does\s+not|doesn't|must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|never|refus(?:e|ing)|forbid(?:ding)?|prohibit(?:ing)?|disallow(?:ing)?|avoid(?:ing)?|refrain(?:ing)?\s+from|without|no|zero)\b/i;
  const REPORTING_ZERO_RE = new RegExp(
    String.raw`\b${REPORTING_VERB_SRC}\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s*(?:,|or|and)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC})*\b`,
    'gi',
  );
  const SUBORD_STATE_ZERO_RE = new RegExp(
    String.raw`\b(?:when|where|while|that|which)\b[^,;.:\n!?—–]*?\b(?:has|have|had|gets?|got)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s*(?:,|or|and)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC})*\b`,
    'gi',
  );
  const ADV_SUBJ_START_RE = new RegExp(
    String.raw`^\s*(?!you\b|the\s+agent\b|agents?\b|the\s+assistant\b|the\s+model\b|stackpowers\b|${NORMATIVE_HOST_WE_PROHIBITION_SRC}\b|mak(?:e|ing)\b|zero\b|no\b|not\b|never\b|refus(?:e|ing)\b|forbid(?:ding)?\b|prohibit(?:ing)?\b|disallow(?:ing)?\b|refrain(?:ing)?\b|avoid(?:ing)?\b|without\b|do(?:ing)?\b)(?:they|it|these|those|(?:the|a|an)\s+[a-z0-9_-]+|[a-z0-9_-]+)\s+(?!ing\b)`,
    'i',
  );
  const FINITE_NEG_WRITE_RE = new RegExp(
    String.raw`\b(?:do\s+not|don't|dont|does\s+not|doesn't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|was\s+not|wasn't|were\s+not|weren't|must\s+not|mustn't|shall\s+not|will\s+not|won't|would\s+not|wouldn't|cannot|can't|could\s+not|couldn't|never|fail(?:s)?\s+to)\s+${POST_NEG_ADV_SRC}(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}(?:${WRITE_TARGET_SRC}|${COORD_PRE_MERGE_SRC}(?:auto[- ]?)?merg(?:e|ing)\b)`,
    'i',
  );
  const CLAUSE_SPLIT_RE = new RegExp(
    String.raw`([,;\n!?—–]+|\s+[-–—]+\s+|\((?=\s*${PAREN_PROHIBITION_LEAD_SRC})|(?:[)\]}|>]|\s+\/|\/(?=\s))(?=\s*${PAREN_PROHIBITION_LEAD_SRC})|[:.](?=\s|$)|\.(?=(?:${POLITE_FILLER_ADV_SRC}(?:\s*,)?\s+){0,3}(?:do\s+not|don't|dont|never|without|no|make\s+zero|making\s+zero|leave|read[- ]only|forbid|forbidding|prohibit|prohibiting|disallow|disallowing|refuse|refusing|avoid|avoiding|refrain|refraining|(?:${MODAL_AGENT_PROHIBITION_SRC}|(?:${HOST_AGENT_NAME_SRC}|we)\s+(?:cannot|can't|do\s+not|don't|dont)))\b))`,
  );
  const READ_ONLY_PROHIBITION_RE = new RegExp(
    String.raw`${GUARDED_STRICT_PROHIBITION_LEADER_SRC}\s+${POST_NEG_ADV_SRC}(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}${WRITE_TARGET_SRC}|\b(?:(?:with|mak(?:e|ing))\s+)?zero\s+${ZERO_NOUN_SRC}\b|\bleave\s+(?:all\s+|the\s+|existing\s+)?(?:files?|code|repo|repository|everything)\s+untouched\b|\bread[- ]only\b`,
  );
  const STRIP_NEG_1_RE = new RegExp(
    String.raw`\b${FULL_NEGATION_LEADER_SRC}\s+${POST_NEG_ADV_SRC}(?:auto[- ]?)?(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}${MUTATE_OR_SHIP_TARGET_SRC}`,
    'g',
  );
  const STRIP_NEG_2_RE = new RegExp(
    String.raw`\b(?:(?:with|mak(?:e|ing))\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s+(?:any\s+|all\s+|the\s+|this\s+|existing\s+)*(?:files?|source\s+code|code|repo|repository|anything|everything))?\b`,
    'g',
  );
  const POLITE_READONLY_RE = new RegExp(`\\b(?:${POLITE_FILLER_ADV_SRC}|read[- ]only|and|or)\\b`, 'g');
  const NOUN_MODIFIER_PHRASE_RE = new RegExp(
    String.raw`^\s*(?:(?:just|only|simply|now|please)\s+)?(?:${MUTATING_VERB_SRC})(?:\s*\/\s*(?:${MUTATING_VERB_SRC}))*\s+(?:behavio(?:u)?rs?|flows?|logic|modes?|handling|semantics|mechanisms?|strateg(?:y|ies)|lifecycles?|paths?|steps?|checks?|code|diffs?|pipelines?|operations?|rules?|changes?|handlers?|functions?|methods?|routes?|tests?|scripts?|schemas?|modules?|helpers?|adapters?|configs|templates?|endpoints?)\b`,
  );
  const MUTATING_ACTION_1_RE = new RegExp(
    String.raw`\b(?:and|then|also|but|yet|instead)\s+(?:(?:please|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
  );
  const MUTATING_ACTION_2_RE = new RegExp(
    String.raw`(?:^|[,;.:\n!?—–]|\s+[-–—]+\s+)\s*(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
  );
  const MERGE_FORBIDDEN_RE = new RegExp(
    String.raw`\b(?:${FULL_NEGATION_LEADER_SRC}|(?:(?:${HOST_AGENT_NAME_SRC}|we|${AGENT_SUBJECT_SRC})\s+${PRE_MODAL_ADV_SRC}(?:cannot|can't)|(?:must|should|shall)\s+${PRE_MODAL_ADV_SRC}(?:not|never)|(?:must|should)n't))\s+${POST_NEG_ADV_SRC}${COORD_PRE_MERGE_SRC}(?:any\s+)?(?:auto[- ]?)?merg(?:e|ing)\b`,
  );
  const REFACTOR_WORD_SRC =
    '(?:refactor(?:ing)?|simplif(?:y|ying)|clean(?:ing)?\\s+up|restructur(?:e|ing)|renam(?:e|ing)|extract(?:ing)?)';
  const REFACTOR_ADV_SRC = '(?:(?:[a-z]{2,15}ly|at\\s+all)\\s+){0,3}';
  const NEG_REFACTOR_NONCONJ_WORD_SRC =
    '(?!(?:and|or|nor|but|yet|then|also|instead|that|which|who|when|where|while)\\b)[a-z0-9_-]+';
  const NEG_REFACTOR_ITEM_SRC =
    `(?:${NEG_REFACTOR_NONCONJ_WORD_SRC}(?:\\s+${NEG_REFACTOR_NONCONJ_WORD_SRC}){0,3})`;
  const COORD_NEG_REFACTOR_PREFIX_SRC =
    `(?:${NEG_REFACTOR_ITEM_SRC}(?:\\s*,\\s*(?:(?:or|nor)\\s+)?|\\s+(?:or|nor)\\s+)${REFACTOR_ADV_SRC}){0,3}`;
  const NEGATED_REFACTOR_RE = new RegExp(
    String.raw`\b(?:do\s+not|don't|dont|does\s+not|doesn't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|was\s+not|wasn't|were\s+not|weren't|must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|will\s+not|won't|would\s+not|wouldn't|cannot|can't|could\s+not|couldn't|never|fail(?:s|ed|ing)?\s+to|without)\s+${REFACTOR_ADV_SRC}${COORD_NEG_REFACTOR_PREFIX_SRC}${REFACTOR_WORD_SRC}(?:(?:\s*,\s*(?:(?:or|nor)\s+)?|\s+(?:or|nor)\s+)${REFACTOR_ADV_SRC}${REFACTOR_WORD_SRC}){0,3}\b`,
    'gi',
  );
  const BUG_LEAD_MOD_SRC =
    '(?!(?:and|or|then|also|refactor|simplify|clean|restructure|rename|extract)\\b)[a-z0-9_-]+';
  const BUG_FIX_LEAD_RE = new RegExp(
    String.raw`^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly)\s+)*fix\s+(?:(?:the|a|an|this|that)\s+)?(?:${BUG_LEAD_MOD_SRC}\s+){0,3}(?:bugs?(?:\s*:|\b)|(?:crash(?:es)?|errors?|failures?|issues?|regressions?)(?=\s*(?::|where\b)))`,
  );
  const SYMPTOM_GUARD_WORD_SRC =
    '(?!(?:and|or|so|to|that|which|who|when|where|while|until|before|after|because|since|unless|avoiding|preventing|reducing|eliminating)\\b|without(?=\\s+(?:(?:causing|introducing|triggering|producing|emitting|hitting|throwing|breaking|raising|creating|crashing|failing|returning|risking|generating)\\s+(?:[a-z0-9_-]+\\s+){0,2}|(?:(?:any|further|new|more|runtime|syntax|type|existing|the|an?)\\s+){1,2})?(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?)\\b)|(?:with|for)(?=\\s+(?:zero|no|fewer|less|minimal|clean(?:er)?|better|proper|safer|faster|clear(?:er)?)\\b)|for(?=\\s+(?:fixing|resolving|stopping|catching|handling)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?)\\b))[a-z0-9_-]+';
  const SYMPTOM_PREDICATE_SRC =
    '(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?|is\\s+broken|does\\s+not|doesn\'t|won\'t|can\'t|cannot|never)';
  const ACTIVE_COORD_REFACTOR_RE = new RegExp(
    String.raw`(?:\b(?:and|then|also)\s+|[;.]\s*)(?:(?:please|kindly|just|now|simply|only)\s+)*(?:refactor|simplify|clean\s+up|restructure|rename|extract)\b(?!\s+(?:${SYMPTOM_GUARD_WORD_SRC}\s+){0,3}${SYMPTOM_PREDICATE_SRC}\b)`,
  );

  cachedHeavyRouteRegexes = {
    MATRIX_BEFORE_REL_RE,
    AGENT_SUBJECT_RE,
    REL_STOP_RE,
    NEG_CUE_RE,
    REPORTING_ZERO_RE,
    SUBORD_STATE_ZERO_RE,
    ADV_SUBJ_START_RE,
    FINITE_NEG_WRITE_RE,
    CLAUSE_SPLIT_RE,
    READ_ONLY_PROHIBITION_RE,
    STRIP_NEG_1_RE,
    STRIP_NEG_2_RE,
    POLITE_READONLY_RE,
    NOUN_MODIFIER_PHRASE_RE,
    MERGE_FORBIDDEN_RE,
    NEGATED_REFACTOR_RE,
    BUG_FIX_LEAD_RE,
    ACTIVE_COORD_REFACTOR_RE,
  };
  return cachedHeavyRouteRegexes;
}

// These are actions only at the head of a request clause, not an inventory of
// words found anywhere in a report, a quotation, or a subordinate objective.
function directive(clause) {
  if (/^(?:merge|hop nhat|gop)\s+(?:(?:the|this|that|a|my|our)\s+)?(?:pr|pull request|#\d+|branch|nhanh)\b/.test(clause)) return 'merge';
  if (/^(?:deploy(?:\s+(?:it|this|the|to|len|production|prod|staging)\b|$)|trien khai (?:len|toi) (?:production|prod|staging)\b)/.test(clause)) return 'deploy';
  if (/^(?:(?:prepare|finish|babysit|ship|chuan bi)\s+(?:(?:the|this|that|a|my|our)\s+)?(?:draft\s+)?(?:pr|pull request|#\d+)|(?:get|make|mark|set)\s+(?:(?:the|this|that|a|my|our)\s+)?(?:draft\s+)?(?:pr|pull request|#\d+)(?:\s+#\d+)?\s+(?:as\s+)?(?:merge[- ])?ready|danh dau\s+(?:pr|pull request|#\d+)(?:\s+nay)?\s+(?:da\s+)?san sang|fix ci|resolve review)\b/.test(clause)) return 'prepare';
  if (/^(?:orchestrate|coordinate)\s+\S/.test(clause)) return 'coordinate';
  if (/^(?:run (?:an? |the )?eval|evaluate (?:skill|agent|workflow)|benchmark skill|hillclimb)\b/.test(clause)) return 'evaluate';
  if (/^run\b.*\b(?:overnight|unattended|autonomous loop)\b/.test(clause)) return 'run';
  if (/^(?:implement|add|build|create|them|tao|trien khai|xay dung|bo sung|khoi tao|tich hop|ket noi|lam(?!\s+(?:sao|the nao|gi|ro|on)\b))\s+\S/.test(clause)) return 'feature';
  if (/^(?:fix|change|edit|refactor|write|update|patch|modify|remove|delete|repair|maintain|redesign|design|simplify|clean up|restructure|rename|extract|optimize|speed up|make(?!\s+(?:sure\b|(?:zero|no)\s+(?:(?:any|all|the|this|existing)\s+)?(?:(?:source\s+code|existing\s+code|code|files?|repo|repository|source)\s+)?(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|touch(?:ing)?)\b))|(?:(?:(?:[2-9]|\d{2,})[- ](?:file|module|package)|multi[- ]file|multi[- ]module|multi[- ]package|repo[- ]wide|codebase[- ]wide|project[- ]wide|workspace[- ]wide|cross[- ]module|cross[- ]package|wide[- ]scale|broad|large[- ]scale|mechanical(?:\s+codemod)?)\s+(?:refactor(?:ing)?|rename|restructur(?:e|ing)|clean\s*up))|sua(?: loi)?|chinh sua|thay doi|cap nhat|toi uu(?: hoa)?|tang toc|xoa|viet(?!\s+(?:gi|sao)\b)|tach|doi ten|cai tien|nang cap|xu ly|khac phuc|cau hinh|dong bo)\s+\S/.test(clause)) return 'edit';
  return null;
}

// Future consent cannot be represented by an unconditional grant in a contract.
function awaitsApproval(text) {
  const condSplitRe = /\b(after|once|when|if|until|before|unless|pending|subject to|wait for|as soon as|sau khi|khi|neu|cho(?!\s+phep\b)|doi|chi khi)\s+/;
  const subSplitRe = /\s*(?:[,;]|\.(?=\s|$)|\b(?:and(?:\s+then)?|or|then|va|roi|sau\s+do)\b)\s*/;
  const leadConnectorRe = /^(?:(?:also|only|once|when|after|until|before|unless|then|still|first|finally|pending|even|if|va|roi|sau\s+do|chi|cung|phai|se|da|van|hay)\s+)+/;
  const enSubject = '(?:i|we|you|they|he|she|someone|anyone|(?:a |an |the )?(?:human|user|owner|maintainer|reviewer|lead|author|admin|approver|team|stakeholder)s?)';
  const enAux = "(?:(?:'ve|'s)\\s+|\\s+(?:(?:have|has|is|are|will|can|may|must|should|to|do|does|did|get|gets|got|give|gives|gave|grant|grants|granted|receive|receives|received)\\s+)?)";
  const enMod = '(?:(?:also|already|explicit|explicitly|final|written|manual|human|finally|my|our|your|their)\\s+)*';
  const enNoun = '(?:approval|confirmation|permission|consent|sign[- ]?off|go[- ]ahead|green light|lgtm)';
  const enNounFollow = '(?=$|\\s+(?:from|by|is|has|arrives?|comes?|granted|given|received|recorded|done|complete|pending|first|on|in|for|to|before)\\b)';
  const enVerb = `(?:approv(?:e|es|ed)|confirm(?:s|ed)?|authoriz(?:e|es|ed)|sign(?:s|ed)?[- ]off|say(?:s)? (?:yes|ok|okay)|give(?:s)? (?:(?:me|us|you) )?(?:the )?(?:go[- ]ahead|green light|ok|okay|${enNoun})|(?:the )?(?:go[- ]ahead|green light)|${enNoun})`;
  const enActiveRe = new RegExp(`^${enSubject}${enAux}${enMod}${enVerb}\\b`);
  const enAcquireRe = /^(?:i|we|you|they)(?:'ve|\s+(?:have|has|get|gets|got|receive|receives|received))\s+/;
  const enGerundAcquireRe = /^(?:getting|receiving|obtaining|having|securing)\s+/;
  const enPossNounRe = new RegExp(`^(?:(?:my|our|your|their|explicit|human|final|[a-z][a-z0-9_-]{1,20}'s|(?:the |an? )?(?:human|owner|reviewer|maintainer|user|team|lead|admin|approver|stakeholder)(?:'s|s')?)\\s+)+${enNoun}${enNounFollow}`);
  const enBareNounRe = new RegExp(`^(?:(?:the|an?)\\s+)?${enNoun}${enNounFollow}`);
  const enPassiveRe = /^(?:(?:(?:it(?:'s| is)|(?:(?:the|this|my|our|your) )?(?:pr|pull request|change|changes|patch|branch|review|reviews) (?:is|are|has been|have been)|is|are|has been|have been|be|been)\s+)?(?:approved|confirmed|authorized|signed[- ]off|given (?:(?:me|us|you) )?(?:the )?(?:go[- ]ahead|green light)|okayed|ok'd)|(?:(?:it|(?:(?:the|this|my|our|your) )?(?:pr|pull request|change|changes|patch|branch|review|reviews))\s+)?(?:gets?|get|got)\s+(?:approved|confirmed|authorized|signed[- ]off|(?:the )?(?:go[- ]ahead|green light)|okayed|ok'd))(?=$|\s+(?:by|from|first|before|in|on|for|to)\b)/;
  const enObjSubject = `(?:${enSubject}|(?!(?:ci|build|tests?|lint|checks?|pipeline|suite|jobs?|server|db|database|it|this|that|there|errors?|failures?|conflicts?|merge|deploy)\\b)(?:(?:the|an?|my|our)\\s+)?(?:(?:tech\\s+)?lead|pm|po|manager|security|qa|[a-z][a-z0-9_-]{1,20}))`;
  const enObjAux = "(?:(?:'s)\\s+|\\s+(?:(?:will|would|does|did|has|have|can|may|might|should|decides?\\s+to|wants?\\s+to)\\s+)?)";
  const enObjVerb = '(?:objects?|blocks?|veto(?:es|ed|s)?|says?\\s+no|stops?|disapproves?|rejects?|pushes?\\s+back|raises?\\s+(?:an?\\s+)?objection)';
  const enObjectionRe = new RegExp(`^${enObjSubject}${enObjAux}${enObjVerb}\\b`);
  const viHonorific = '(?:anh|chi|sep|em|ban|co|chu|bac|ong|ba)';
  const viRoleOrName = '(?:tech\\s+lead|pm|po|tl|qa|cto|ceo|lead|manager|owner|reviewer|maintainer|admin|[a-z][a-z0-9_-]{1,20})';
  const viSubject = `(?:${viHonorific}(?:\\s+(?!(?:da|se|cung|duoc|phai|chinh|khong|chua|duyet|phe|xac|dong|cho|chap|thong|bat|lgtm|ok(?:ay)?)\\b)${viRoleOrName})?|minh|toi|chu(?:\\s+du\\s+an|\\s+repo)?|nguoi\\s+(?:duyet|review|phu\\s+trach)|khach\\s+hang|maintainer|owner|reviewer|tech\\s+lead|lead|team|pm|po|manager|moi\\s+nguoi)`;
  const viVerb = '(?:duyet|phe\\s+duyet|xac\\s+nhan|dong\\s+y|cho\\s+phep|chap\\s+thuan|thong\\s+qua|bat\\s+den\\s+xanh|lgtm|ok(?:ay)?)';
  const viApprovalRe = new RegExp(`^(?:${viSubject}\\s+(?:(?:da|se|cung|duoc|phai|chinh\\s+thuc)\\s+)*${viVerb}|(?:(?:pr|pull request|ban va|nhanh|no|${viSubject})\\s+)?duoc\\s+(?:${viSubject}\\s+)?${viVerb}|(?:co\\s+)?(?:su\\s+)?(?:phe\\s+duyet|xac\\s+nhan|dong\\s+y|cho\\s+phep|chap\\s+thuan)(?:\\s+(?:cua|tu)\\s+${viSubject})?)\\b`);

  const parts = text.split(condSplitRe);
  for (let i = 1; i < parts.length; i += 2) {
    const delim = parts[i];
    const body = parts[i + 1] || '';
    const matched = body.split(subSplitRe).some((raw) => {
      const trimmed = raw.trim();
      if (!trimmed) return false;
      if (viApprovalRe.test(trimmed)) return true;
      const sub = trimmed.replace(leadConnectorRe, '');
      if (!sub) return false;
      const acquired = sub.replace(enAcquireRe, '').replace(enGerundAcquireRe, '');
      return (
        enActiveRe.test(sub) ||
        enPossNounRe.test(acquired) ||
        enBareNounRe.test(acquired) ||
        enPassiveRe.test(sub) ||
        viApprovalRe.test(sub) ||
        (delim === 'unless' && enObjectionRe.test(sub))
      );
    });
    if (matched) return true;
  }
  return false;
}

export function requestDecision(text) {
  const lower = text.toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    // Hide quoted instructions, but retain a quoted object for prohibitions such as do not modify `auth.js`.
    .replace(/`{3}[\s\S]*?`{3}|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(?<!\w)'[^'\n]*'(?!\w)|^\s*>[^\n]*/gm, ' "quoted" ');
  const folded = foldDiacritics(lower);
  const {
    readOnlyExplainStart, viExplainStart, isReviewRequest, viReviewRequest,
    PLAN_LEAD_RE, viPlanLead, viReadOnlyProhibition, MUTATING_ACTION_1_RE, MUTATING_ACTION_2_RE,
  } = getFastRouteRegexes();

  const stripPrefix = (part) => part.trim().replace(/^(?:(?:please|kindly|can you|could you|would you|will you|help me(?: to)?|i want(?: you)? to|hay|vui long|giup (?:minh|toi|anh)|(?:minh|toi|anh) (?:dang )?muon(?: ban| em)?|ban|em)\s+)+/, '');
  const clauses = (value) => value.split(/(?:[,;!?\n]|[.](?=\s|$)|\b(?:and(?:\s+then)?|then|also|va|roi|sau\s+do|dong\s+thoi)\b)\s*/)
    .filter((part) => part.trim());
  const [first = '', ...rest] = clauses(folded);
  const original = stripPrefix(first);
  const lead = original.replace(/^(?:just|only|chi)\s+/, '');
  const plan = PLAN_LEAD_RE.test(lead) || viPlanLead.test(lead) || /^(?:plan|ke hoach)\b/.test(lead);
  const review = /^(?:review|audit|inspect (?:changes|diff|pr)|ra soat)\b/.test(lead) ||
    isReviewRequest.test(lead) || viReviewRequest.test(lead);
  const explain = readOnlyExplainStart.test(lead) || viExplainStart.test(lead) ||
    /^(?:investigate|inspect|check|diagnose|assess|dieu tra|tim hieu|kiem tra|xem|is|does|what|why|should)\b/.test(lead);
  const readEndpoint = plan ? 'plan' : review ? 'review' : explain ? 'explain' : null;
  const only = /^(?:only|chi)\b|\b(?:only|thoi)\b/.test(original);
  const actions = new Set();
  if (!readEndpoint) {
    const firstAction = directive(lead);
    if (firstAction) actions.add(firstAction);
    if (lead === 'merge' && /^deploy (?:the |this |that )?(?:pr|pull request|#\d+)\b/.test(rest[0])) actions.add('merge');
    if (
      !firstAction &&
      rest.length > 0 &&
      /^(?:fix|change|edit|refactor|simplify|clean up|restructure|rename|extract|update|patch|modify|remove|delete|optimize)$/.test(lead) &&
      ['edit', 'feature'].includes(directive(stripPrefix(rest[0])))
    ) {
      actions.add('edit');
    }
  }

  // "Review and fix" is two requests. "Explain how to add and remove" is
  // one. Do not promote a quoted, reported or embedded action into a grant.
  const nested = readEndpoint && /\b(?:how|whether|which|that(?! (?:pr|diff|file)\b)|if|to|cach|de|lieu|neu)\b/.test(lead);
  // In "Plan: add X and update Y", both items belong to the plan.
  // A colon in a drive path, URL or file:line is not a list heading.
  const informationalList = readEndpoint && /[:：](?=\s|$|[a-z])/.test(lead);

  const HAS_ANY_NEG_OR_RO_CUE =
    /\b(?:not|never|cannot|without|no|zero|untouched|read[- ]only|dont|wont|khong|dung|chua|chi\s+doc)|n't|\b(?:refus|forbid|prohibit|disallow|refrain|avoid)/i.test(
      `${lower} ${folded}`,
    );

  const maskDescriptiveClauses = (src) => {
    const {
      CLAUSE_SPLIT_RE,
      REPORTING_ZERO_RE,
      SUBORD_STATE_ZERO_RE,
      MATRIX_BEFORE_REL_RE,
      AGENT_SUBJECT_RE,
      ADV_SUBJ_START_RE,
      REL_STOP_RE,
      NEG_CUE_RE,
      FINITE_NEG_WRITE_RE,
    } = getHeavyRouteRegexes();
    return src
      .split(CLAUSE_SPLIT_RE)
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg;
        const s = seg
          .replace(REPORTING_ZERO_RE, ' __zero_obs__ ')
          .replace(SUBORD_STATE_ZERO_RE, ' __zero_obs__ ');
        let out = '';
        let pos = 0;
        const clauseIntroRe = /\b(?:that|which|who|when|where|while)\b/g;
        const firstNonWs = s.search(/\S/);
        let m;
        while ((m = clauseIntroRe.exec(s)) !== null) {
          if (m.index < pos) continue;
          if (firstNonWs === -1 || m.index <= firstNonWs) continue;
          const kw = m[0];
          const before = s.slice(Math.max(0, m.index - 80), m.index);
          const afterKw = s.slice(m.index + kw.length);
          if (kw === 'that' || kw === 'which' || kw === 'who') {
            if (MATRIX_BEFORE_REL_RE.test(before) || AGENT_SUBJECT_RE.test(afterKw)) continue;
          } else if (!ADV_SUBJ_START_RE.test(afterKw)) {
            continue;
          }
          const stopMatch = REL_STOP_RE.exec(afterKw);
          const relEnd = stopMatch ? m.index + kw.length + stopMatch.index : s.length;
          const span = s.slice(m.index, relEnd);
          if (kw === 'that' || kw === 'which' || kw === 'who') {
            if (!NEG_CUE_RE.test(span)) {
              clauseIntroRe.lastIndex = relEnd;
              continue;
            }
          } else if (!FINITE_NEG_WRITE_RE.test(span)) {
            continue;
          }
          out += s.slice(pos, m.index) + ' ';
          pos = relEnd;
          clauseIntroRe.lastIndex = pos;
        }
        return (out + s.slice(pos)).replace(/__zero_obs__/g, ' ');
      })
      .join('');
  };

  const prohibitionText = HAS_ANY_NEG_OR_RO_CUE ? maskDescriptiveClauses(lower) : lower;
  const hasReadOnlyProhibition =
    HAS_ANY_NEG_OR_RO_CUE &&
    (getHeavyRouteRegexes().READ_ONLY_PROHIBITION_RE.test(prohibitionText) || viReadOnlyProhibition.test(folded));
  const strippedNegations = HAS_ANY_NEG_OR_RO_CUE
    ? (() => {
        const { STRIP_NEG_1_RE, STRIP_NEG_2_RE, POLITE_READONLY_RE, NOUN_MODIFIER_PHRASE_RE } = getHeavyRouteRegexes();
        return prohibitionText
          .replace(STRIP_NEG_1_RE, ' __neg_clause__ ')
          .replace(STRIP_NEG_2_RE, ' __neg_clause__ ')
          .replace(/\bleave\s+(?:all\s+|the\s+|existing\s+)?(?:files?|code|repo|repository|everything)\s+untouched\b/g, ' __neg_clause__ ')
          .replace(/\(((?:[^()]|\([^()]*\))*)\)/g, (full, inner, offset, str) => {
            if (!/(?:__neg_clause__|\bread[- ]only\b)/.test(inner)) return full;
            const remainder = inner
              .replace(/__neg_clause__/g, ' ')
              .replace(POLITE_READONLY_RE, ' ')
              .replace(/[\s,;:.!?]+/g, '');
            if (remainder !== '') return full;
            const after = str.slice(offset + full.length);
            return NOUN_MODIFIER_PHRASE_RE.test(after) ? ' ' : '; ';
          })
          .replace(/__neg_clause__/g, ' ')
          .replace(/\bmerge[- ]ready\b/g, ' ');
      })()
    : lower.replace(/\bmerge[- ]ready\b/g, ' ');
  // A comma inside "do not push, deploy, and edit" separates prohibited
  // verbs, not new requests. A mask can remove grants, never introduce one.
  if (!informationalList && (readEndpoint || actions.size > 0 || viReadOnlyProhibition.test(lead))) {
    const continuation = (part) => {
      const clause = stripPrefix(part);
      // An independent ", and edit" can share a stated PR object.
      if (clause === 'edit' && /\b(?:pr|pull request)\b/.test(lead) && /,\s*and(?:\s+also)?\s+edit$/.test(folded)) return 'edit';
      return directive(clause);
    };
    const unmasked = HAS_ANY_NEG_OR_RO_CUE
      ? new Set(clauses(foldDiacritics(strippedNegations)).slice(1).map(continuation))
      : null;
    for (const part of rest) {
      if (nested && !/^(?:please|kindly|hay|vui long)\b/.test(part)) continue;
      const action = continuation(part);
      if (action && (!unmasked || unmasked.has(action))) actions.add(action);
    }
  }
  // A separate local imperative can follow a test/build status sentence
  // or an inspection aside. Neither construction delegates remote actions.
  const afterCheck = !readEndpoint && rest.length === 1 &&
    /^(?:if|when) (?:the )?(?:tests?|checks?|build|ci|suite|pipeline) (?:pass|passes|succeeds?|is green|are green)\.\s+/.test(folded) &&
    directive(stripPrefix(rest[0])) === 'edit';
  // Parentheses are not consent. Accept only a single affirmative check
  // status; an unknown or conditional aside stays part of the inspection.
  const aside = !informationalList && !rest.length &&
    /^(?:inspect|check|diagnose)\s+[^()]+ \(([^()]+)\)\s+(?:please )?(?:fix|repair) (?:it|this)$/.exec(lead);
  const afterAside = aside && !/\b(?:how|whether|why|if|to|plan)\b/.test(lead) &&
    /^(?:now that )?(?:the )?(?:tests?|checks?|build|ci|suite|pipeline) (?:pass|passes|passed|succeeds?|succeeded|is green|are green)$/.test(aside[1]);
  if ((afterCheck || afterAside) && !awaitsApproval(folded)) actions.add('edit');
  const prepare = actions.has('prepare');
  const merge = actions.has('merge');
  const deploy = actions.has('deploy');
  const actionScanText = plan
    ? strippedNegations.replace(PLAN_LEAD_RE, ' ')
    : strippedNegations;
  const hasMutatingAction =
    MUTATING_ACTION_1_RE.test(actionScanText) ||
    MUTATING_ACTION_2_RE.test(actionScanText);

  const mergeForbidden = (HAS_ANY_NEG_OR_RO_CUE && getHeavyRouteRegexes().MERGE_FORBIDDEN_RE.test(prohibitionText)) ||
    /\b(?:khong|chua|dung)\s+(?:duoc\s+)?(?:merge|gop|hop nhat)\b/.test(folded);
  const deployForbidden = /\b(?:do not|don't|dont|no|never|without|khong|chua|dung)\s+(?:duoc\s+)?deploy(?:ing)?\b/.test(folded);
  const noAction = [first, ...rest].some((part) => {
    const clause = stripPrefix(part);
    return /(?:^|\(\s*)(?:(?:i'm |i am |i was )?(?:just|only) asking|(?:just|only) a question|take no action|no action(?:s)?(?: needed| required)?|do nothing|(?:do not|don't|dont) (?:take (?:any )?action|do anything))\b/.test(clause) ||
      /(?:^|\(\s*)(?:(?:anh |em |minh |toi )?chi hoi|dung lam gi|khong (?:can )?(?:lam gi|thuc hien gi|hanh dong))\b/.test(clause);
  });
  const pendingApproval = (merge || deploy) && awaitsApproval(folded);
  const requestedWrite = actions.size > 0;
  const readLimit = hasReadOnlyProhibition || (readEndpoint && only);
  // Preparation can stop at review without editing or landing the PR.
  const requiresWrite = requestedWrite && !(prepare && actions.size === 1 && hasReadOnlyProhibition);
  const conflict = (readLimit && (hasMutatingAction || requiresWrite)) || (only && prepare && merge) ||
    (merge && mergeForbidden && !prepare) || (deploy && deployForbidden);
  const allowWrite = requestedWrite && !noAction && !pendingApproval && !readLimit && !conflict && (!deploy || merge);
  const allowMerge = allowWrite && merge && !mergeForbidden;
  const allowDeploy = allowMerge && deploy && !deployForbidden;
  const authority = { allow_write: allowWrite, allow_merge: allowMerge, allow_deploy: allowDeploy };
  if (!allowWrite) {
    // Read-only goals may follow context or a leading prohibition. Resolving
    // them here cannot turn a conditional or an embedded request into a grant.
    const hasLeadingProhibition = hasReadOnlyProhibition || mergeForbidden || deployForbidden;
    const trailingParts = rest.length
      ? rest
      : folded.split(/(?:\s*[—–]\s*|\s+-\s+|\b(?:but|yet|instead)\b)\s*/).slice(1);
    const isTrailingReviewPart = (part) => {
      const sub = stripPrefix(part)
        .replace(/^(?:(?:but|yet|instead)\s+)+/, '')
        .replace(/^(?:just|only|simply|chi)\s+/, '');
      return /^(?:review|audit|inspect\s+(?:the\s+)?(?:changes|diff|pr)|ra\s+soat)\b/.test(sub) ||
        isReviewRequest.test(part) || viReviewRequest.test(part);
    };
    const trailingReview = hasLeadingProhibition && !hasMutatingAction && !conflict &&
      trailingParts.some(isTrailingReviewPart);
    const trailingExplanation = /^(?:if|when)\b/.test(lead) && rest.some((part) =>
      readOnlyExplainStart.test(part) || viExplainStart.test(part));
    const endpoint = readEndpoint || (trailingReview ? 'review' : 'explain');
    let reason = null;
    if (pendingApproval) reason = 'E13: Approval is still pending. Confirm authorization before taking action.';
    else if (conflict) reason = 'E15/E13: Contradictory instructions; clarify the authorized action before changes.';
    else if (deploy && !merge) reason = 'E13: Deployment does not imply permission to merge. Clarify the integration boundary.';
    else if (!readEndpoint && !trailingReview && !trailingExplanation && !hasReadOnlyProhibition && !noAction) reason = 'E15: No clear change request. Confirm the action and scope.';
    return {
      endpoint,
      authority,
      reason,
      pendingApproval,
      promptConflict: conflict,
      readOnlyLimit: Boolean(readLimit || readEndpoint || trailingReview || trailingExplanation || noAction),
      noAction,
      neutral: Boolean(!readEndpoint && !trailingReview && !trailingExplanation && !hasReadOnlyProhibition && !noAction && !pendingApproval && !conflict && !(deploy && !merge)),
    };
  }

  let endpoint = 'implement-and-verify';
  if (allowDeploy) endpoint = 'deployed';
  else if (allowMerge) endpoint = 'merged';
  else if (prepare || actions.has('coordinate')) endpoint = 'merge-ready';
  else if (actions.has('evaluate')) endpoint = 'accepted';
  return { endpoint, authority, prepare, createsFeature: actions.has('feature') };
}
