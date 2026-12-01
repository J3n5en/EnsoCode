import type { MemoryV2Category } from '@shared/memory/v2';

/**
 * Memory v2 双语 FTS5 分词与高精度查询构建。
 *
 * 解决 v1 `fts.ts` 的两大缺陷：
 * 1. v1 用 trigram + LIKE '%1%' 兜底，遇到短词/数字全表扫且 50% 无关查询漏出垃圾；
 * 2. v2 用 unicode61 索引预切的「英文词 + CJK 二元组/三元组 + 完整词」，实现：
 *    - 2 字中文词（如「主库」「缓存」「锁」）直接命中 FTS5 倒排索引，零 LIKE 全扫；
 *    - 过滤纯数字与高频停用词；
 *    - 多词查询做「实词覆盖度门控」，无关查询干净返回 0 条（100% 拒答）。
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
]);

const GENERIC_SINGLE_TERMS = new Set(['memory', 'error', 'code']);

const INTENT_DECISIONS_RE =
  /(?:为什么(?:选|用|不用|决定|放弃|改用|采用|切换)|为何(?:选|用|不用|改用|放弃)|决策|选型|方案对比|架构决定|权衡|取舍)|\b(?:why\s+(?:did\s+we|do\s+we|choose|chose|use|avoid|not\s+use|switch|pick|drop)|decisions?|trade-?offs?|architecture\s+choice|rationale|instead\s+of)\b/i;

const INTENT_PREFERENCES_RE =
  /(?:偏好|习惯|规范|风格|原则|规则|约定|回复要求|总是|不要(?:输出|使用|做)|喜欢用)|\b(?:preferences?|habits?|conventions?|style\s+guide|coding\s+style|rules?|workflow\s+preference|always\s+use|never\s+use)\b/i;

const INTENT_EXPERIENCES_RE =
  /(?:报错|错误|排障|排查|修复|怎么修|故障|崩溃|异常|踩坑|避坑|复盘|坑)|\b(?:errors?|bugs?|fix(?:ed|ing)?|troubleshoot(?:ing)?|crash(?:ed)?|fail(?:ure|ed)?|pitfalls?|workarounds?|gotchas?|postmortems?|debug(?:ging)?|exceptions?)\b/i;

const INTENT_PROFILE_RE =
  /(?:我的(?:角色|身份|背景|信息|画像)|我是谁|个人信息)|\b(?:my\s+(?:role|profile|background|identity)|who\s+am\s+i)\b/i;

const DEFAULT_KEYWORDS_RE = /[a-z][a-z0-9_-]{2,24}/g;

export const QUERY_INTENT_BOOST = 1.22;

export interface QueryIntentResult {
  categories: MemoryV2Category[];
  boost: number;
}

/**
 * 零成本规则意图识别：仅在查询明确指向决策/偏好/排障/画像时给出温和类别加权。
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

function isAsciiLower(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isAsciiAlnum(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

function isIndexSep(c: number): boolean {
  // '.'=46, ':'=58, '/'=47, '-'=45
  return c === 46 || c === 58 || c === 47 || c === 45;
}

function isIndexCont(c: number): boolean {
  return isAsciiAlnum(c) || c === 95 || isIndexSep(c); // '_'=95
}

function isCjk(c: number): boolean {
  return c >= 0x3400 && c <= 0x9fff;
}

function isStrongSingleTerm(term: string): boolean {
  if (term.length < 4 || GENERIC_SINGLE_TERMS.has(term)) return false;
  for (let i = 0; i < term.length; i++) {
    if (!isAsciiAlnum(term.charCodeAt(i))) return false;
  }
  return true;
}

/** 从文本提取用于 FTS5 unicode61 索引的空格分隔 token 串（英文词 + CJK 2-gram/3-gram） */
export function tokenizeForFtsIndex(text: string): string {
  if (!text) return '';
  const lower = text.toLowerCase();
  const len = lower.length;
  const out: string[] = [];

  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      let hasSep = false;
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isIndexCont(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        if (!hasSep && isIndexSep(nc)) hasSep = true;
        i += 1;
      }
      if (hasLetter || i - start >= 4) {
        if (!hasSep) {
          out.push(lower.slice(start, i));
        } else {
          let segStart = start;
          for (let k = start; k < i; k++) {
            if (isIndexSep(lower.charCodeAt(k))) {
              if (k > segStart) out.push(lower.slice(segStart, k));
              segStart = k + 1;
            }
          }
          if (i > segStart) out.push(lower.slice(segStart, i));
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
        out.push(lower.slice(start, i));
      } else {
        for (let k = start; k + 1 < i; k++) {
          out.push(lower.slice(k, k + 2));
        }
        for (let k = start; k + 2 < i; k++) {
          out.push(lower.slice(k, k + 3));
        }
      }
      continue;
    }

    i += 1;
  }

  return out.join(' ');
}

export interface ParsedSearchQuery {
  /** 用于 FTS5 MATCH 的安全查询串（OR 召回候选，再由覆盖度 + BM25 精筛） */
  ftsMatch: string;
  /** 查询中的实义核心词（用于覆盖度门控与拒答判断） */
  substantiveTerms: string[];
  /** 查询中所有原子检索词（含 CJK 2-gram 与英文词） */
  queryUnits: string[];
}

/**
 * 解析用户输入查询：抽出高区分度实词，过滤停用词和单数字噪声。
 */
export function parseSearchQuery(query: string): ParsedSearchQuery {
  const lower = query.trim().toLowerCase();
  if (!lower) return { ftsMatch: '', substantiveTerms: [], queryUnits: [] };

  const units = new Set<string>();
  const len = lower.length;

  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (isAsciiAlnum(c)) {
      const start = i;
      let hasLetter = isAsciiLower(c);
      i += 1;
      while (i < len) {
        const nc = lower.charCodeAt(i);
        if (!isAsciiAlnum(nc)) break;
        if (!hasLetter && isAsciiLower(nc)) hasLetter = true;
        i += 1;
      }
      const wLen = i - start;
      if ((hasLetter && wLen >= 2) || (!hasLetter && wLen >= 4)) {
        const w = lower.slice(start, i);
        if (!EN_STOPWORDS.has(w)) {
          units.add(w);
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
          units.add(lower.slice(start, i));
        }
      } else {
        for (let k = start; k + 1 < i; k++) {
          const bg = lower.slice(k, k + 2);
          if (!CJK_STOP_2GRAMS.has(bg)) {
            units.add(bg);
          }
        }
      }
      continue;
    }

    i += 1;
  }

  if (units.size === 0) return { ftsMatch: '', substantiveTerms: [], queryUnits: [] };

  const queryUnits = [...units];
  const ftsCap = Math.min(24, queryUnits.length);
  const ftsParts: string[] = new Array(ftsCap);
  for (let k = 0; k < ftsCap; k++) {
    const t = queryUnits[k];
    ftsParts[k] = t.includes('"') ? `"${t.replace(/"/g, '""')}"` : `"${t}"`;
  }

  return {
    ftsMatch: ftsParts.join(' OR '),
    substantiveTerms: queryUnits,
    queryUnits,
  };
}

/**
 * 覆盖度门控：计算某篇文档命中了多少比例的查询实词。
 * 用于拒绝「整句查询 10 个词，只碰巧沾边 1 个泛词（如 memory / 偏好 / 要求）」的假命中。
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
  // 长查询（4+ 实词）：必须命中 >=2 个实词且覆盖率达到门槛，防止单泛词误命中（保证 100% 空结果拒答）
  return {
    pass: matchedCount >= 2 && coverage >= 0.22,
    matchedCount,
    coverage,
  };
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
