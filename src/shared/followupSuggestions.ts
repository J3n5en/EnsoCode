export const FOLLOWUP_MAX_COUNT = 3;
export const FOLLOWUP_MAX_CHARS = 60;

const MAX_USER_CONTEXT_CHARS = 1200;
const MAX_ASSISTANT_CONTEXT_CHARS = 2400;

export interface ParseFollowupOptions {
  maxCount?: number;
  maxChars?: number;
}

export interface FollowupTurnContext {
  lastUserMessage: string;
  lastAssistantMessage: string;
  locale?: string;
  maxCount?: number;
  maxChars?: number;
}

export interface FollowupSidecarPrompt {
  systemPrompt: string;
  userPrompt: string;
  /** 旁路建议强制最低思考开销，且绝不写入主会话上下文 */
  effort: 'minimal';
  thinkingLevel: 'off';
  reasoningEnabled: false;
  persistToMainContext: false;
  maxCount: number;
  maxChars: number;
}

const LIST_PREFIX_RE = /^(?:[-*•·–—]\s+|\d+[.)、]\s*|\[\d+\]\s*)/;
const TRAILING_PUNCT_RE = /[.!?。！？,，;；:：~～…\s]+$/;

/** 无意义寒暄 / 客套 / 元话语（去首尾标点并小写后匹配） */
const PHATIC_EXACT = new Set([
  'ok',
  'okay',
  'sure',
  'yes',
  'no',
  'yep',
  'nope',
  'got it',
  'understood',
  'sounds good',
  'looks good',
  'great',
  'nice',
  'awesome',
  'cool',
  'perfect',
  'thanks',
  'thank you',
  'thx',
  'ty',
  'no problem',
  'np',
  "you're welcome",
  'you are welcome',
  'good job',
  'well done',
  'hi',
  'hello',
  'hey',
  'bye',
  'goodbye',
  'see you',
  'anything else',
  'hope this helps',
  'let me know if you need anything else',
  'let me know if you have any questions',
  'feel free to ask',
  '好',
  '好的',
  '好呀',
  '好哒',
  '行',
  '可以',
  '收到',
  '明白',
  '明白了',
  '知道',
  '知道了',
  '了解',
  '没问题',
  '太好了',
  '不错',
  '很棒',
  '厉害',
  '谢谢',
  '多谢',
  '感谢',
  '非常感谢',
  '辛苦了',
  '不客气',
  '你好',
  '您好',
  '嗨',
  '哈喽',
  '再见',
  '拜拜',
  '希望对你有帮助',
  '还有什么需要帮忙的吗',
  '还有什么可以帮你的',
  '还有其他问题吗',
  '如需帮助请告诉我',
]);

const PHATIC_PREFIXES = [
  'let me know if you ',
  'feel free to ask',
  'hope that helps',
  'hope this helps',
  'is there anything else',
  'here are ',
  'suggested follow-up',
  'follow-up suggestions',
  'next steps',
  '好的，以下',
  '好的,以下',
  '以下是',
  '下面是一些',
  '你可以试试',
  '还有什么需要',
  '还有什么可以帮',
  '如果还有其他问题',
  '如有其他问题',
];

function stripWrappingQuotes(text: string): string {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['‘', '’'],
    ['「', '」'],
    ['『', '』'],
  ];
  let current = text;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of pairs) {
      if (
        current.length >= open.length + close.length &&
        current.startsWith(open) &&
        current.endsWith(close)
      ) {
        current = current.slice(open.length, current.length - close.length).trim();
        changed = true;
      }
    }
  }
  return current;
}

function truncateByCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars
    .slice(0, maxChars - 1)
    .join('')
    .trimEnd()}…`;
}

function isPhaticText(text: string): boolean {
  const canonical = text.toLowerCase().replace(TRAILING_PUNCT_RE, '').trim();
  if (!canonical) return true;
  if (PHATIC_EXACT.has(canonical)) return true;
  return PHATIC_PREFIXES.some((prefix) => canonical.startsWith(prefix));
}

function containsCodeFence(text: string): boolean {
  return text.includes('```') || text.includes('~~~');
}

/** 归一化单条建议；空串、代码围栏、无意义寒暄返回 null */
export function normalizeFollowupSuggestion(
  raw: string,
  maxChars: number = FOLLOWUP_MAX_CHARS
): string | null {
  if (typeof raw !== 'string') return null;
  if (containsCodeFence(raw)) return null;

  let text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return null;

  text = text.replace(LIST_PREFIX_RE, '').trim();
  text = stripWrappingQuotes(text);
  if (!text || containsCodeFence(text)) return null;
  if (isPhaticText(text)) return null;

  const limit = Math.max(1, Math.floor(maxChars));
  const clipped = truncateByCodePoints(text, limit).trim();
  if (!clipped || isPhaticText(clipped)) return null;
  return clipped;
}

function extractCandidatesFromJson(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const list = record.suggestions ?? record.followups ?? record.items;
    if (Array.isArray(list)) {
      return list.filter((item): item is string => typeof item === 'string');
    }
  }
  return null;
}

function tryParseJsonCandidates(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 允许模型把 JSON 数组包在 ```json ... ``` 围栏内，提取其中纯 JSON 内容
  const fencedJson = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  const candidateText = fencedJson ? fencedJson[1].trim() : trimmed;
  if (!candidateText.startsWith('[') && !candidateText.startsWith('{')) {
    return null;
  }
  try {
    return extractCandidatesFromJson(JSON.parse(candidateText));
  } catch {
    return null;
  }
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '\n').replace(/~~~[\s\S]*?~~~/g, '\n');
}

function dedupeKey(text: string): string {
  return text.toLowerCase().replace(TRAILING_PUNCT_RE, '').trim();
}

/**
 * 解析并归一化旁路生成的后续建议：
 * - 支持字符串数组、JSON 数组/对象或逐行列表文本
 * - 过滤空串、代码围栏与无意义寒暄
 * - 按忽略大小写与尾部标点的方式去重
 * - 裁剪至每条 <= maxChars（默认 60），最多保留 maxCount（默认 3）条
 */
export function parseFollowupSuggestions(
  raw: unknown,
  options: ParseFollowupOptions = {}
): string[] {
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? FOLLOWUP_MAX_COUNT));
  const maxChars = Math.max(1, Math.floor(options.maxChars ?? FOLLOWUP_MAX_CHARS));
  if (maxCount === 0) return [];

  let candidates: string[] = [];
  if (typeof raw === 'string') {
    const fromJson = tryParseJsonCandidates(raw);
    if (fromJson) {
      candidates = fromJson;
    } else {
      candidates = stripFencedCodeBlocks(raw).split(/\r?\n/);
    }
  } else {
    const fromJson = extractCandidatesFromJson(raw);
    if (fromJson) candidates = fromJson;
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = normalizeFollowupSuggestion(candidate, maxChars);
    if (!normalized) continue;
    const key = dedupeKey(normalized);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= maxCount) break;
  }

  return out;
}

function clipContext(text: string, limit: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return truncateByCodePoints(trimmed, limit);
}

/**
 * 构造旁路 Follow-up 建议生成请求：
 * - 强制最低 effort（thinkingLevel: 'off', reasoningEnabled: false）
 * - 显式声明不进入主会话上下文（persistToMainContext: false）
 */
export function buildFollowupSidecarPrompt(input: FollowupTurnContext): FollowupSidecarPrompt {
  const maxCount = Math.max(1, Math.floor(input.maxCount ?? FOLLOWUP_MAX_COUNT));
  const maxChars = Math.max(1, Math.floor(input.maxChars ?? FOLLOWUP_MAX_CHARS));
  const localeHint = input.locale?.trim()
    ? `Write suggestions in locale "${input.locale.trim()}".`
    : 'Match the language of the latest user message.';

  const systemPrompt = [
    'You are an out-of-band sidecar suggestion generator.',
    'Your output is strictly ephemeral and MUST NEVER be persisted into or referenced by the main conversation context.',
    'Use minimal effort and do not perform deep reasoning.',
    `Return ONLY a JSON array of up to ${maxCount} concise, actionable next-step prompts the user might send next.`,
    `Each item must be <= ${maxChars} characters, single-line, concrete, and free of greetings, filler, numbering, or markdown code fences.`,
    localeHint,
  ].join(' ');

  const userSnippet = clipContext(input.lastUserMessage, MAX_USER_CONTEXT_CHARS);
  const assistantSnippet = clipContext(input.lastAssistantMessage, MAX_ASSISTANT_CONTEXT_CHARS);

  const sections: string[] = [];
  if (userSnippet) sections.push(`User:\n${userSnippet}`);
  if (assistantSnippet) sections.push(`Assistant:\n${assistantSnippet}`);
  const userPrompt =
    sections.length > 0
      ? `Based on the latest exchange below, suggest up to ${maxCount} next user prompts as a JSON string array:\n\n${sections.join('\n\n')}`
      : `Suggest up to ${maxCount} concise next user prompts as a JSON string array.`;

  return {
    systemPrompt,
    userPrompt,
    effort: 'minimal',
    thinkingLevel: 'off',
    reasoningEnabled: false,
    persistToMainContext: false,
    maxCount,
    maxChars,
  };
}
