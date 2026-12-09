import type { MemoryV2CodeAnchor } from './v2';

/**
 * 纯函数 0-token 代码锚点重定位引擎（无 Node / Electron 依赖）：
 * 判定顺序：文件缺失 -> 文件 hash 命中(intact) -> 规范化精确子串重定位(moved) -> 种子行 + Token LCS 窗口匹配(changed / missing)。
 */

export type CodeAnchorStatus = 'intact' | 'moved' | 'changed' | 'missing';

export interface CodeAnchorCheckResult {
  anchor: MemoryV2CodeAnchor;
  status: CodeAnchorStatus;
  similarity: number;
  currentLines?: [number, number];
  currentText?: string;
}

const MAX_SEED_LINES = 3;
const MIN_SEED_LINE_CHARS = 12;
const MAX_CANDIDATE_HITS = 50;
const CHANGED_SIMILARITY_THRESHOLD = 0.6;
const MAX_CURRENT_TEXT_CHARS = 320;
const TOKEN_RE = /[\u3400-\u9fff]|[a-z0-9_]+/gi;

function normalizeLineText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
}

function countNewlines(text: string, endExclusive = text.length): number {
  let count = 0;
  for (let i = 0; i < endExclusive; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_RE);
  return matches ?? [];
}

function tokenLcsLength(a: readonly string[], b: readonly string[]): number {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return 0;
  // 保证内层循环为较短序列，减少内存占用
  const short = n <= m ? a : b;
  const long = n <= m ? b : a;
  let prev = new Uint16Array(short.length + 1);
  let curr = new Uint16Array(short.length + 1);
  for (let i = 1; i <= long.length; i++) {
    const li = long[i - 1];
    curr[0] = 0;
    for (let j = 1; j <= short.length; j++) {
      if (li === short[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[short.length];
}

function tokenLcsSimilarity(a: readonly string[], b: readonly string[]): number {
  const denom = a.length + b.length;
  if (denom === 0) return 0;
  return (2 * tokenLcsLength(a, b)) / denom;
}

function countSharedTokens(
  wanted: readonly string[],
  lineFreq: ReadonlyMap<string, number>
): number {
  const used = new Map<string, number>();
  let shared = 0;
  for (const tok of wanted) {
    const avail = lineFreq.get(tok) ?? 0;
    if (avail === 0) continue;
    const prev = used.get(tok) ?? 0;
    if (prev < avail) {
      used.set(tok, prev + 1);
      shared += 1;
    }
  }
  return shared;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars - 1;
  const prev = text.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…`;
}

function roundSimilarity(score: number): number {
  return Math.round(score * 1000) / 1000;
}

export function relocateCodeAnchor(
  anchor: MemoryV2CodeAnchor,
  currentFileText: string | null,
  currentFileHash: string | null
): CodeAnchorCheckResult {
  if (currentFileText === null) {
    return { anchor, status: 'missing', similarity: 0 };
  }

  if (currentFileHash && anchor.hash && currentFileHash === anchor.hash) {
    return {
      anchor,
      status: 'intact',
      similarity: 1,
      currentLines: [anchor.lines[0], anchor.lines[1]],
    };
  }

  const normFile = normalizeLineText(currentFileText);
  const normExcerpt = normalizeLineText(anchor.excerpt);
  if (!normExcerpt.trim()) {
    return { anchor, status: 'missing', similarity: 0 };
  }

  // 精确子串匹配：存在多处时取最接近原起始行的位置
  const excerptNewlines = countNewlines(normExcerpt);
  let bestExactStart = -1;
  let bestExactDist = Number.POSITIVE_INFINITY;
  let searchFrom = 0;
  while (searchFrom <= normFile.length) {
    const idx = normFile.indexOf(normExcerpt, searchFrom);
    if (idx === -1) break;
    const startLine = countNewlines(normFile, idx) + 1;
    const dist = Math.abs(startLine - anchor.lines[0]);
    if (dist < bestExactDist) {
      bestExactDist = dist;
      bestExactStart = startLine;
    }
    searchFrom = idx + 1;
  }
  if (bestExactStart !== -1) {
    return {
      anchor,
      status: 'moved',
      similarity: 1,
      currentLines: [bestExactStart, bestExactStart + excerptNewlines],
    };
  }

  // 种子行定位 + Token 级 LCS 窗口搜索
  const fileLines = normFile.split('\n');
  const excerptLines = normExcerpt.split('\n');
  const L = Math.max(1, excerptLines.length);

  const seeds = excerptLines
    .map((line, offset) => ({ text: line.trim(), offset }))
    .filter((entry) => entry.text.length >= MIN_SEED_LINE_CHARS)
    .sort((a, b) => b.text.length - a.text.length)
    .slice(0, MAX_SEED_LINES);

  const candidateStarts = new Set<number>();
  for (const seed of seeds) {
    if (candidateStarts.size >= MAX_CANDIDATE_HITS) break;
    for (let i = 0; i < fileLines.length; i++) {
      if (fileLines[i].includes(seed.text)) {
        candidateStarts.add(Math.max(0, i - seed.offset));
        if (candidateStarts.size >= MAX_CANDIDATE_HITS) break;
      }
    }
  }

  if (candidateStarts.size === 0) {
    const wantedLines = excerptLines
      .map((line, offset) => ({ offset, tokens: tokenize(line) }))
      .filter((entry) => entry.tokens.length > 0);

    for (let i = 0; i < fileLines.length && candidateStarts.size < MAX_CANDIDATE_HITS; i++) {
      const lineTokens = tokenize(fileLines[i]);
      if (lineTokens.length === 0) continue;
      const freq = new Map<string, number>();
      for (const tok of lineTokens) {
        freq.set(tok, (freq.get(tok) ?? 0) + 1);
      }
      for (const wanted of wantedLines) {
        const shared = countSharedTokens(wanted.tokens, freq);
        if (shared * 2 >= wanted.tokens.length) {
          candidateStarts.add(Math.max(0, i - wanted.offset));
          if (candidateStarts.size >= MAX_CANDIDATE_HITS) break;
        }
      }
    }
  }

  if (candidateStarts.size === 0 && fileLines.length > 0) {
    const fallbackIdx = Math.max(0, Math.min(fileLines.length - 1, anchor.lines[0] - 1));
    candidateStarts.add(fallbackIdx);
  }

  const excerptTokens = tokenize(normExcerpt);
  if (excerptTokens.length === 0) {
    return { anchor, status: 'missing', similarity: 0 };
  }

  const windowLens = [...new Set([L, Math.ceil(L * 1.25) + 1, Math.max(1, Math.floor(L * 0.75))])];

  let bestScore = 0;
  let bestStartIdx = 0;
  let bestEndLine = 1;
  let bestText = '';
  let bestDist = Number.POSITIVE_INFINITY;

  for (const startIdx of candidateStarts) {
    for (const winLen of windowLens) {
      const endExclusive = Math.min(fileLines.length, startIdx + winLen);
      if (endExclusive <= startIdx) continue;
      const windowText = fileLines.slice(startIdx, endExclusive).join('\n');
      const windowTokens = tokenize(windowText);
      const score = tokenLcsSimilarity(excerptTokens, windowTokens);
      const dist = Math.abs(startIdx + 1 - anchor.lines[0]);
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        bestScore = score;
        bestStartIdx = startIdx;
        bestEndLine = endExclusive;
        bestText = windowText;
        bestDist = dist;
      }
    }
  }

  const similarity = roundSimilarity(bestScore);
  if (bestScore >= CHANGED_SIMILARITY_THRESHOLD) {
    return {
      anchor,
      status: 'changed',
      similarity,
      currentLines: [bestStartIdx + 1, bestEndLine],
      currentText: clipText(bestText, MAX_CURRENT_TEXT_CHARS),
    };
  }

  return { anchor, status: 'missing', similarity };
}
