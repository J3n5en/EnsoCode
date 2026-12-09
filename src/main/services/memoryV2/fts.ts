import type { MemoryV2Category } from '@shared/memory/v2';

/**
 * Memory v2 双语分词、意图识别与通用查询解析。
 *
 * 设计要点：
 * 1. 索引仅切「英文词（含代码标识符双轨切分：保留完整小写标识符 + 按 `_`/camelCase/PascalCase/字母数字边界拆出的 >=2 字符子词）+ CJK 2-gram」，
 *    去掉查询端不使用的 CJK 3-gram，索引体积与写入/重建耗时大幅下降；
 * 2. 先做零成本规则意图识别，再在保留核心主题词的前提下剥离自然语言意图壳词（如「为什么决定用」「报错怎么修」），
 *    避免壳词碎片污染覆盖度门控；
 * 3. 对连续 CJK 片段的重叠 2-gram 按片段长度与整句上限压缩分母权重，
 *    防止长中文自然句因重叠切分被覆盖度门控误杀，同时保持零硬编码同义词表与 0% 误报拒答边界。
 */

const EN_STOPWORDS = new Set([
  'a',
  'about',
  'all',
  'also',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'been',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'into',
  'is',
  'it',
  'just',
  'me',
  'my',
  'not',
  'of',
  'on',
  'or',
  'our',
  'should',
  'some',
  'that',
  'the',
  'this',
  'to',
  'us',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const CJK_STOP_2GRAMS = new Set([
  '怎么',
  '怎样',
  '什么',
  '如何',
  '为什',
  '可以',
  '进行',
  '关于',
  '一个',
  '一下',
  '以及',
  '是否',
  '需要',
  '应该',
  '使用',
  '通过',
  '这个',
  '那个',
  '现在',
  '以前',
  '之前',
  '之后',
  '上次',
  '相关',
  '问题',
  '方式',
  '方法',
  '时候',
  '如果',
  '或者',
  '没有',
  '已经',
  '还是',
  '所有',
  '就是',
  '不是',
  '我们',
  '我的',
  '哪些',
  '哪里',
  '记得',
  '请问',
  '帮我',
  '注意',
  '导致',
  '出现',
  '经常',
  '一直',
  '一般',
  '容易',
  '可能',
  '以后',
  '这里',
  '那里',
  '这样',
  '那样',
  '为了',
  '因为',
  '所以',
  '但是',
  '不过',
  '其实',
  '然后',
]);

const GENERIC_SINGLE_TERMS = new Set(['memory', 'error', 'code']);

const INTENT_DECISIONS_RE =
  /(?:为什么(?:选|用|不用|决定|放弃|改用|采用|切换)|为何(?:选|用|不用|改用|放弃)|决策|选型|方案对比|架构决定|权衡|取舍)|\b(?:why\s+(?:did\s+we|do\s+we|choose|chose|use|avoid|not\s+use|switch|pick|drop)|decisions?|trade-?offs?|architecture\s+choice|rationale|instead\s+of)\b/i;

const INTENT_PREFERENCES_RE =
  /(?:偏好|习惯|规范|风格|原则|规则|约定|(?:回复|审查|代码|编码|格式|提交|测试|输出)要求|总是|不要(?:输出|使用|做)|喜欢用)|\b(?:preferences?|habits?|conventions?|style\s+guide|coding\s+style|rules?|workflow\s+preference|always\s+use|never\s+use)\b/i;

const INTENT_EXPERIENCES_RE =
  /(?:报错|错误|排障|排查|修复|怎么修|故障|崩溃|异常|踩坑|避坑|复盘|坑)|\b(?:errors?|bugs?|fix(?:ed|ing)?|troubleshoot(?:ing)?|crash(?:ed)?|fail(?:ure|ed)?|pitfalls?|workarounds?|gotchas?|postmortems?|debug(?:ging)?|exceptions?)\b/i;

const INTENT_PROFILE_RE =
  /(?:我的(?:角色|身份|背景|信息|画像)|我是谁|个人信息)|\b(?:my\s+(?:role|profile|background|identity)|who\s+am\s+i)\b/i;

// 通用自然语言壳词（剥离时替换为空格，防止相邻中文拼出垃圾跨界 2-gram）
const UNIVERSAL_SCAFFOLDING_RE =
  /(?:为什么(?:决定不用|决定用|决定|不用|选用|采用|选择|改用|放弃|切换|选|用)?|为何(?:决定|不用|选用|采用|改用|放弃|选|用)?|怎么(?:修复|解决|排查|定位|处理|查|办|修)|如何(?:修复|解决|排查|定位|处理)|上次|之前|以前|我们的|我的|请问|帮我(?:查|找)?)/g;

const INTENT_SCAFFOLDING_MAP: Record<MemoryV2Category, RegExp | null> = {
  decisions: /(?:方案对比|架构决定|选型|决策|决定用|决定|权衡|取舍|方案)/g,
  preferences: /(?:偏好规范|规范偏好|偏好设置|回复要求|偏好|规范|习惯|约定|风格|原则|规则|要求)/g,
  experiences: /(?:报错|错误|排障|排查|修复|故障|崩溃|异常|踩坑|避坑|复盘)/g,
  profile: /(?:我是谁|个人信息|角色|身份|背景|画像)/g,
  context: null,
};

const INTENT_EN_SCAFFOLDING_MAP: Record<MemoryV2Category, RegExp | null> = {
  decisions:
    /\b(?:choose|chose|avoid|switch|pick|drop|decisions?|rationale|trade-?offs?|instead\s+of)\b/gi,
  preferences: /\b(?:preferences?|habits?|conventions?|style\s+guide|coding\s+style|rules?)\b/gi,
  experiences:
    /\b(?:errors?|bugs?|fix(?:ed|ing)?|troubleshoot(?:ing)?|crash(?:ed)?|fail(?:ure|ed)?|pitfalls?|workarounds?|gotchas?|postmortems?|debug(?:ging)?|exceptions?)\b/gi,
  profile: /\b(?:role|profile|background|identity)\b/gi,
  context: null,
};

const DEFAULT_KEYWORDS_RE = /[a-z][a-z0-9_-]{2,24}/g;

export const QUERY_INTENT_BOOST = 1.5;

export interface QueryIntentResult {
  categories: MemoryV2Category[];
  boost: number;
}

/**
 * 零成本规则意图识别：仅在查询明确指向决策/偏好/排障/画像时给出类别加权。
 * 绝不绕过相关性门控，无关查询仍 100% 拒答。
 */
export function detectQueryIntent(query: string): QueryIntentResult {
  const trimmed = query.trim();
  if (!trimmed) return { categories: [], boost: 1 };
  const categories: MemoryV2Category[] = [];
  if (INTENT_DECISIONS_RE.test(trimmed)) categories.push('decisions');
  if (INTENT_PREFERENCES_RE.test(trimmed)) categories.push('preferences');
  if (INTENT_EXPERIENCES_RE.test(trimmed)) categories.push('experiences');
  if (INTENT_PROFILE_RE.test(trimmed)) categories.push('profile');
  return categories.length > 0
    ? { categories, boost: QUERY_INTENT_BOOST }
    : { categories, boost: 1 };
}

function isAsciiUpper(c: number): boolean {
  return c >= 65 && c <= 90;
}

function isAsciiLower(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isAsciiAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isAsciiAlnum(c: number): boolean {
  return isAsciiAlpha(c) || isAsciiDigit(c);
}

function isAsciiIdentChar(c: number): boolean {
  return isAsciiAlnum(c) || c === 95;
}

function isCjk(c: number): boolean {
  return c >= 0x3400 && c <= 0x9fff;
}

function isStrongSingleTerm(term: string): boolean {
  if (term.length < 4 || GENERIC_SINGLE_TERMS.has(term)) return false;
  for (let i = 0; i < term.length; i++) {
    if (!isAsciiIdentChar(term.charCodeAt(i))) return false;
  }
  return true;
}

function isValidIndexToken(hasLetter: boolean, length: number): boolean {
  return (hasLetter && length >= 2) || (!hasLetter && length >= 4);
}

/**
 * 将保留原始大小写的代码标识符（仅含 `[A-Za-z0-9_]` 且无首尾 `_`）按 `_`、camelCase、
 * PascalCase 与字母/数字边界切分为子 token，并追加到 `out`（去重跳过与 `fullLower` 相同的单段）。
 *
 * 边界规则：
 * - `_` 分隔（`validate_permission` -> `validate`, `permission`）
 * - `lower -> Upper`（`searchSessionTranscripts` -> `search`, `session`, `transcripts`）
 * - `UPPER -> Upper + lower`（`HTTPServer` -> `http`, `server`）
 * - `digit -> alpha`（`MemoryV2Store` -> `memory`, `v2`, `store`）
 * - `alpha -> digit` 仅在当前子段长度 >= 2 时切分（保留 `v2` / `s3`，切分 `http2Server` -> `http`, `server`）
 */
function emitCodeIdentifierSubTokens(
  text: string,
  start: number,
  end: number,
  fullLower: string,
  out: string[]
): void {
  let segStart = start;
  while (segStart < end) {
    while (segStart < end && text.charCodeAt(segStart) === 95) segStart += 1;
    if (segStart >= end) break;
    let segEnd = segStart;
    while (segEnd < end && text.charCodeAt(segEnd) !== 95) segEnd += 1;

    let partStart = segStart;
    let partHasLetter = isAsciiAlpha(text.charCodeAt(partStart));
    for (let j = segStart + 1; j <= segEnd; j++) {
      let isBoundary = j === segEnd;
      if (!isBoundary) {
        const prev = text.charCodeAt(j - 1);
        const curr = text.charCodeAt(j);
        if (isAsciiLower(prev) && isAsciiUpper(curr)) {
          isBoundary = true;
        } else if (
          isAsciiUpper(prev) &&
          isAsciiUpper(curr) &&
          j + 1 < segEnd &&
          isAsciiLower(text.charCodeAt(j + 1))
        ) {
          isBoundary = true;
        } else if (isAsciiDigit(prev) && isAsciiAlpha(curr)) {
          isBoundary = true;
        } else if (isAsciiAlpha(prev) && isAsciiDigit(curr) && j - partStart >= 2) {
          isBoundary = true;
        }
      }

      if (isBoundary) {
        const partLen = j - partStart;
        if (isValidIndexToken(partHasLetter, partLen)) {
          const sub = text.slice(partStart, j).toLowerCase();
          if (sub !== fullLower) {
            out.push(sub);
          }
        }
        partStart = j;
        if (j < segEnd) {
          partHasLetter = isAsciiAlpha(text.charCodeAt(j));
        }
      } else if (!partHasLetter && isAsciiAlpha(text.charCodeAt(j))) {
        partHasLetter = true;
      }
    }

    segStart = segEnd + 1;
  }
}

/**
 * 从文本提取用于 FTS5 unicode61 与内存倒排索引的 token 数组：
 * - 英文词与代码标识符双轨切分：在 `.toLowerCase()` 破坏大小写边界前保留完整小写标识符
 *   （如 `memoryv2store`、`validate_permission`），并额外输出按 `_`/camelCase/PascalCase/字母数字边界
 *   拆出的子词（仅保留含字母且长度>=2 或 纯数字且长度>=4 的词）；
 * - 中文连续串切 2-gram（单字仅在 runLen===1 时保留）；不再输出未使用的 3-gram。
 */
export function tokenizeToArray(text: string): string[] {
  if (!text) return [];
  const len = text.length;
  const out: string[] = [];

  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiAlpha(c);
      let hasUnderscore = false;
      let hasMixedBoundary = false;
      let prev = c;
      i += 1;
      while (i < len) {
        const nc = text.charCodeAt(i);
        if (!isAsciiIdentChar(nc)) break;
        if (nc === 95) {
          hasUnderscore = true;
        } else {
          if (!hasLetter && isAsciiAlpha(nc)) hasLetter = true;
          if (!hasMixedBoundary && prev !== 95) {
            if (
              (isAsciiLower(prev) && isAsciiUpper(nc)) ||
              (isAsciiUpper(prev) && isAsciiLower(nc)) ||
              (isAsciiDigit(prev) && isAsciiAlpha(nc)) ||
              (isAsciiAlpha(prev) && isAsciiDigit(nc))
            ) {
              hasMixedBoundary = true;
            }
          }
        }
        prev = nc;
        i += 1;
      }

      // 去掉末尾悬挂下划线（如 "foo_" -> "foo"）
      let end = i;
      while (end > start && text.charCodeAt(end - 1) === 95) {
        end -= 1;
      }

      const wLen = end - start;
      const fullLower = text.slice(start, end).toLowerCase();
      if (isValidIndexToken(hasLetter, wLen)) {
        out.push(fullLower);
      }
      if (hasUnderscore || hasMixedBoundary) {
        emitCodeIdentifierSubTokens(text, start, end, fullLower, out);
      }
      continue;
    }

    if (isCjk(c)) {
      const start = i;
      i += 1;
      while (i < len && isCjk(text.charCodeAt(i))) i += 1;
      const runLen = i - start;
      if (runLen === 1) {
        out.push(text.slice(start, i));
      } else {
        for (let k = start; k + 1 < i; k++) {
          out.push(text.slice(k, k + 2));
        }
      }
      continue;
    }

    i += 1;
  }

  return out;
}

/** 从文本提取用于 FTS5 unicode61 索引的空格分隔 token 串（英文词 + CJK 2-gram） */
export function tokenizeForFtsIndex(text: string): string {
  return tokenizeToArray(text).join(' ');
}

export type QueryConceptKind = 'ascii' | 'cjk';

export interface QueryConceptGroup {
  /** 查询原文切出的单个检索词 */
  token: string;
  /** 是否为高区分度单英文实词 */
  isStrong: boolean;
  /** 结构权重：ASCII 实词为 1.0，连续 CJK 重叠 2-gram 按片段长度与整句上限压缩 */
  weight: number;
  /** 来源类型 */
  kind: QueryConceptKind;
}

export interface ParseSearchQueryOptions {
  /** 是否剥离自然语言意图壳词（默认 true；精确日志检索或内容留存对比应设为 false） */
  stripIntentScaffolding?: boolean;
  /** 是否构建 FTS5 MATCH 串（默认 true；内存倒排索引检索可传 false 省去字符串拼接） */
  buildFtsMatch?: boolean;
}

export interface ParsedSearchQuery {
  /** 用于 FTS5 MATCH 的安全查询串（OR 召回候选，再由覆盖度 + BM25 精筛） */
  ftsMatch: string;
  /** 查询中的实义核心词（原文切词，用于覆盖度门控与 dream 对比） */
  substantiveTerms: string[];
  /** 查询中所有原子检索词（原文切词，含 CJK 2-gram 与英文词） */
  queryUnits: string[];
  /** 检索词组（携带单 token 结构权重，用于覆盖度与 IDF 门控） */
  conceptGroups: QueryConceptGroup[];
  /** 检测到的查询意图 */
  intent: QueryIntentResult;
  /** 被剥离的意图壳词（可选弱加分线索，绝不计入覆盖度门控分母） */
  optionalCueTerms: string[];
}

function stripScaffoldingForSearch(
  lower: string,
  intent: QueryIntentResult
): { cleaned: string; cueTerms: string[] } {
  const cueSet = new Set<string>();
  let cleaned = lower.replace(UNIVERSAL_SCAFFOLDING_RE, ' ');

  if (intent.categories.length > 0) {
    const applyEnglishStrip = lower.length <= 120;
    for (let i = 0; i < intent.categories.length; i++) {
      const cat = intent.categories[i];
      const cjkRe = INTENT_SCAFFOLDING_MAP[cat];
      if (cjkRe) {
        cjkRe.lastIndex = 0;
        cleaned = cleaned.replace(cjkRe, (match) => {
          for (const tok of tokenizeToArray(match)) {
            if (!CJK_STOP_2GRAMS.has(tok) && tok.length >= 2) cueSet.add(tok);
          }
          return ' ';
        });
      }
      if (applyEnglishStrip) {
        const enRe = INTENT_EN_SCAFFOLDING_MAP[cat];
        if (enRe) {
          enRe.lastIndex = 0;
          cleaned = cleaned.replace(enRe, (match) => {
            for (const tok of tokenizeToArray(match)) {
              if (!EN_STOPWORDS.has(tok) && tok.length >= 3) cueSet.add(tok);
            }
            return ' ';
          });
        }
      }
    }
  }

  return { cleaned: cleaned.trim(), cueTerms: [...cueSet] };
}

interface ExtractedUnitsAndGroups {
  queryUnits: string[];
  conceptGroups: QueryConceptGroup[];
}

function extractUnitsAndConceptGroups(lower: string): ExtractedUnitsAndGroups {
  const queryUnits: string[] = [];
  const conceptGroups: QueryConceptGroup[] = [];
  const seenTokens = new Set<string>();
  const len = lower.length;

  const pushToken = (token: string, isStrong: boolean, weight: number, kind: QueryConceptKind) => {
    if (!token || seenTokens.has(token)) return;
    seenTokens.add(token);
    queryUnits.push(token);
    conceptGroups.push({ token, isStrong, weight, kind });
  };

  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isAsciiIdentChar(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        i += 1;
      }
      let end = i;
      while (end > start && lower.charCodeAt(end - 1) === 95) {
        end -= 1;
      }
      const wLen = end - start;
      if (isValidIndexToken(hasLetter, wLen)) {
        const w = lower.slice(start, end);
        if (!EN_STOPWORDS.has(w)) {
          pushToken(w, isStrongSingleTerm(w), 1, 'ascii');
        }
      }
      continue;
    }

    if (isCjk(c)) {
      const start = i;
      i += 1;
      while (i < len && isCjk(lower.charCodeAt(i))) i += 1;
      const runLen = i - start;
      if (runLen === 1) {
        if (len <= 2) {
          pushToken(lower.slice(start, i), false, 1, 'cjk');
        }
        continue;
      }

      const bigrams: string[] = [];
      for (let k = start; k + 1 < i; k++) {
        const bg = lower.slice(k, k + 2);
        if (!CJK_STOP_2GRAMS.has(bg) && !seenTokens.has(bg)) {
          bigrams.push(bg);
        }
      }
      if (bigrams.length > 0) {
        // 连续 CJK 片段的重叠 2-gram 共享字符且约半数跨词界：将整段总权重按上限封顶，防止长中文自然句撑爆分母
        const perBigramWeight =
          bigrams.length === 1 ? 0.8 : Math.min(1.5, 0.55 + 0.22 * bigrams.length) / bigrams.length;
        for (let k = 0; k < bigrams.length; k++) {
          pushToken(bigrams[k], false, perBigramWeight, 'cjk');
        }
      }
      continue;
    }

    i += 1;
  }

  // 整句 CJK 2-gram 总权重封顶：混合查询中避免中文上下文淹没英文核心词，纯中文长句保持可控分母
  let hasAscii = false;
  let cjkWeightSum = 0;
  for (let idx = 0; idx < conceptGroups.length; idx++) {
    const g = conceptGroups[idx];
    if (g.kind === 'cjk') {
      cjkWeightSum += g.weight;
    } else {
      hasAscii = true;
    }
  }
  const maxCjkTotal = hasAscii ? 1.2 : 1.5;
  if (cjkWeightSum > maxCjkTotal) {
    const scale = maxCjkTotal / cjkWeightSum;
    for (let idx = 0; idx < conceptGroups.length; idx++) {
      if (conceptGroups[idx].kind === 'cjk') {
        conceptGroups[idx].weight *= scale;
      }
    }
  }

  return { queryUnits, conceptGroups };
}

/**
 * 解析用户输入查询：
 * 1. 先识别查询意图；
 * 2. 剥离自然语言意图壳词（仅当剥离后仍保留核心主题词时生效，避免纯意图查询变空）；
 * 3. 抽出实词与带分母压缩权重的检索词组，过滤停用词和单数字噪声。
 */
export function parseSearchQuery(query: string, opts?: ParseSearchQueryOptions): ParsedSearchQuery {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const intent = detectQueryIntent(trimmed);
  if (!lower) {
    return {
      ftsMatch: '',
      substantiveTerms: [],
      queryUnits: [],
      conceptGroups: [],
      intent,
      optionalCueTerms: [],
    };
  }

  const stripIntent = opts?.stripIntentScaffolding ?? true;
  let extracted: ExtractedUnitsAndGroups | null = null;
  let optionalCueTerms: string[] = [];

  if (stripIntent) {
    const { cleaned, cueTerms } = stripScaffoldingForSearch(lower, intent);
    extracted = cleaned ? extractUnitsAndConceptGroups(cleaned) : null;
    optionalCueTerms = cueTerms;
  }

  // 若未启用剥离，或剥离壳词后无剩余实词（如用户只搜「我的偏好」），使用原查询切词
  if (!extracted || extracted.queryUnits.length === 0) {
    extracted = extractUnitsAndConceptGroups(lower);
    optionalCueTerms = [];
  }

  const { queryUnits, conceptGroups } = extracted;
  if (queryUnits.length === 0) {
    return {
      ftsMatch: '',
      substantiveTerms: [],
      queryUnits: [],
      conceptGroups: [],
      intent,
      optionalCueTerms: [],
    };
  }

  let ftsMatch = '';
  if (opts?.buildFtsMatch !== false) {
    const limit = Math.min(queryUnits.length, 32);
    const ftsParts: string[] = new Array(limit);
    for (let i = 0; i < limit; i++) {
      const t = queryUnits[i];
      ftsParts[i] = t.includes('"') ? `"${t.replace(/"/g, '""')}"` : `"${t}"`;
    }
    ftsMatch = ftsParts.join(' OR ');
  }

  return {
    ftsMatch,
    substantiveTerms: queryUnits,
    queryUnits,
    conceptGroups,
    intent,
    optionalCueTerms,
  };
}

/**
 * 覆盖度门控：计算某篇文档命中了多少比例的查询实词（字符串子串版，供 sessionSearch 等调用方复用）。
 */
export function computeTermCoverage(
  substantiveTerms: readonly string[],
  docTextLower: string
): { matchedCount: number; coverage: number; hasStrongSingleMatch: boolean } {
  const total = substantiveTerms.length;
  if (total === 0) {
    return { matchedCount: 0, coverage: 0, hasStrongSingleMatch: false };
  }
  let matchedCount = 0;
  let hasStrongSingleMatch = false;
  for (let i = 0; i < total; i++) {
    const term = substantiveTerms[i];
    if (docTextLower.includes(term)) {
      matchedCount += 1;
      if (!hasStrongSingleMatch && isStrongSingleTerm(term)) {
        hasStrongSingleMatch = true;
      }
    }
  }
  return {
    matchedCount,
    coverage: matchedCount / total,
    hasStrongSingleMatch,
  };
}

/**
 * 决定候选文档是否通过「相关性下限」：
 * - 单实词查询：命中即可；
 * - 2–3 实词查询：至少命中 1 个高区分度词 或 覆盖 >= 50%；
 * - 4+ 实词长查询（如自然语言整句）：至少命中 2 个实词 且 覆盖 >= 22%（避免沾边 1 个泛词就吐出垃圾）。
 */
export function passesRelevanceGate(
  substantiveTerms: readonly string[],
  docTextLower: string
): { pass: boolean; matchedCount: number; coverage: number } {
  const { matchedCount, coverage, hasStrongSingleMatch } = computeTermCoverage(
    substantiveTerms,
    docTextLower
  );
  if (matchedCount === 0) return { pass: false, matchedCount: 0, coverage: 0 };
  const total = substantiveTerms.length;
  if (total <= 1) return { pass: true, matchedCount, coverage };
  if (total <= 3) {
    return {
      pass: matchedCount >= 2 || hasStrongSingleMatch || coverage >= 0.5,
      matchedCount,
      coverage,
    };
  }
  return {
    pass: matchedCount >= 2 && coverage >= 0.22,
    matchedCount,
    coverage,
  };
}

export interface ConceptGateResult {
  pass: boolean;
  matchedCount: number;
  coverage: number;
  headerCoverage: number;
}

/**
 * 单 token 检索词组级覆盖度与相关性门控（供内存倒排索引与 1-hop 邻居 O(groups) 评估）：
 * - 对连续 CJK 2-gram 使用分母压缩权重，防止长中文自然句被重叠切分稀释覆盖度；
 * - 4+ 词长查询在无高区分度单实词命中时严格要求命中 >=2 且覆盖 >= 22%，守住无关查询 0% FPR。
 */
export function evaluateConceptGate(
  groups: readonly QueryConceptGroup[],
  hasToken: (tok: string) => boolean,
  hasHeaderToken?: (tok: string) => boolean
): ConceptGateResult {
  const total = groups.length;
  if (total === 0) {
    return { pass: false, matchedCount: 0, coverage: 0, headerCoverage: 0 };
  }

  let matchedCount = 0;
  let totalWeight = 0;
  let matchedWeight = 0;
  let headerMatchedWeight = 0;
  let hasStrongSingleMatch = false;

  for (let g = 0; g < total; g++) {
    const group = groups[g];
    const w = group.weight;
    totalWeight += w;
    if (!hasToken(group.token)) continue;
    matchedCount += 1;
    matchedWeight += w;
    if (!hasStrongSingleMatch && group.isStrong) {
      hasStrongSingleMatch = true;
    }
    if (hasHeaderToken?.(group.token)) {
      headerMatchedWeight += w;
    }
  }

  if (matchedCount === 0 || totalWeight <= 0) {
    return { pass: false, matchedCount: 0, coverage: 0, headerCoverage: 0 };
  }

  const coverage = matchedWeight / totalWeight;
  const headerCoverage = headerMatchedWeight / totalWeight;
  let pass: boolean;
  if (total <= 1) {
    pass = true;
  } else if (totalWeight <= 3.2) {
    pass =
      hasStrongSingleMatch ||
      (total <= 3 ? matchedCount >= 2 || coverage >= 0.5 : matchedCount >= 2 && coverage >= 0.22);
  } else {
    pass = matchedCount >= 2 && coverage >= 0.22;
  }

  return { pass, matchedCount, coverage, headerCoverage };
}

/** 从标题与正文启发式抽取默认关键词（当模型未显式提供 keywords 时兜底） */
export function extractDefaultKeywords(title: string, body: string, max = 6): string[] {
  const text = `${title}\n${body}`.toLowerCase();
  const counts = new Map<string, number>();
  DEFAULT_KEYWORDS_RE.lastIndex = 0;
  let m: RegExpExecArray | null = DEFAULT_KEYWORDS_RE.exec(text);
  while (m !== null) {
    const w = m[0];
    if (!EN_STOPWORDS.has(w)) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    m = DEFAULT_KEYWORDS_RE.exec(text);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}
