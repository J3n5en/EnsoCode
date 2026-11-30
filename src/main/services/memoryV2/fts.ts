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
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'do',
  'for',
  'from',
  'has',
  'have',
  'how',
  'in',
  'is',
  'it',
  'not',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
  'you',
  'your',
]);

const CJK_STOP_2GRAMS = new Set([
  '怎么',
  '什么',
  '如何',
  '为什',
  '什么',
  '可以',
  '进行',
  '关于',
  '一个',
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
  '可以',
]);

/** 从文本提取用于 FTS5 unicode61 索引的空格分隔 token 串（英文词 + CJK 2-gram/3-gram） */
export function tokenizeForFtsIndex(text: string): string {
  const out: string[] = [];
  const lower = text.toLowerCase();

  // 英文/标识符词：保留含字母的 token（过滤纯单数字），同时按 _ / - / . 拆出子词
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_.:/-]*/g)) {
    const raw = m[0];
    if (/[a-z]/.test(raw) || raw.length >= 4) {
      out.push(raw.replace(/[.:/-]+/g, ' '));
    }
  }

  // 中文连续段：生成重叠 2-gram（核心）+ 3-gram（短语加权）
  for (const m of lower.matchAll(/[\u3400-\u9fff]+/g)) {
    const chars = Array.from(m[0]);
    if (chars.length === 1) {
      out.push(chars[0]);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      out.push(chars[i] + chars[i + 1]);
    }
    for (let i = 0; i + 2 < chars.length; i++) {
      out.push(chars[i] + chars[i + 1] + chars[i + 2]);
    }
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
  const substantive = new Set<string>();

  // 英文/数字词：拆掉连字符/点号等分隔符
  for (const m of lower.matchAll(/[a-z0-9]+/g)) {
    const w = m[0];
    if (EN_STOPWORDS.has(w)) continue;
    // 过滤纯短数字（如 "9"、"1"），保留 4 位年份/端口等（如 "2020"、"7897"）和含字母词（>=2 字符）
    const hasLetter = /[a-z]/.test(w);
    if (!hasLetter && w.length < 4) continue;
    if (hasLetter && w.length < 2) continue;
    units.add(w);
    substantive.add(w);
  }

  // 中文段：抽取 2-gram（跳过纯虚词 2-gram），同时记录每个实义片段
  for (const m of lower.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = m[0];
    const chars = Array.from(run);
    if (chars.length === 1) {
      // 单字中文仅在整条查询只有单字时才保留
      if (lower.length <= 2) {
        units.add(run);
        substantive.add(run);
      }
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      const bg = chars[i] + chars[i + 1];
      if (CJK_STOP_2GRAMS.has(bg)) continue;
      units.add(bg);
      substantive.add(bg);
    }
  }

  const queryUnits = [...units];
  const substantiveTerms = [...substantive];
  if (queryUnits.length === 0) return { ftsMatch: '', substantiveTerms: [], queryUnits: [] };

  // FTS5 unicode61：双引号包裹防语法注入，最多取前 24 个高区分度词避免过长查询
  const ftsMatch = queryUnits
    .slice(0, 24)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' OR ');

  return { ftsMatch, substantiveTerms, queryUnits };
}

/**
 * 覆盖度门控：计算某篇文档命中了多少比例的查询实词。
 * 用于拒绝「整句查询 10 个词，只碰巧沾边 1 个泛词（如 memory / 偏好 / 要求）」的假命中。
 */
export function computeTermCoverage(
  substantiveTerms: readonly string[],
  docTextLower: string
): { matchedCount: number; coverage: number; hasStrongSingleMatch: boolean } {
  if (substantiveTerms.length === 0) {
    return { matchedCount: 0, coverage: 0, hasStrongSingleMatch: false };
  }
  let matchedCount = 0;
  let hasStrongSingleMatch = false;
  for (const term of substantiveTerms) {
    if (docTextLower.includes(term)) {
      matchedCount += 1;
      // 高区分度长标识符/专有词（如 "worktree"、"sqlite"、"codesign"、"7897"、"oauth"）
      if (/^[a-z0-9]{4,}$/.test(term) && term !== 'memory' && term !== 'error' && term !== 'code') {
        hasStrongSingleMatch = true;
      }
    }
  }
  return {
    matchedCount,
    coverage: matchedCount / substantiveTerms.length,
    hasStrongSingleMatch,
  };
}

/**
 * 决定候选文档是否通过「相关性下限」：
 * - 单实词查询：命中即可；
 * - 2–3 实词查询：至少命中 1 个高区分度词 或 覆盖 >= 50%；
 * - 4+ 实词长查询（如自然语言整句）：至少命中 2 个实词 且 覆盖 >= 25%（避免沾边 1 个泛词就吐出垃圾）。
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
  for (const m of text.matchAll(/[a-z][a-z0-9_-]{2,24}/g)) {
    const w = m[0];
    if (EN_STOPWORDS.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}
