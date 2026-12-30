import { quotesAsMarkdown } from './quoteBlock';

/** 工作区搜索（mod+k）纯逻辑：文档模型 + 排序/过滤契约，无 electron / fs / React 依赖。 */

export type WorkspaceSearchScope = 'project' | 'all' | 'all-including-archived';

export const WORKSPACE_SEARCH_SCOPES: readonly WorkspaceSearchScope[] = [
  'project',
  'all',
  'all-including-archived',
];

export function cycleWorkspaceSearchScope(
  scope: WorkspaceSearchScope,
  backwards = false
): WorkspaceSearchScope {
  const count = WORKSPACE_SEARCH_SCOPES.length;
  const index = WORKSPACE_SEARCH_SCOPES.indexOf(scope);
  return WORKSPACE_SEARCH_SCOPES[(index + (backwards ? count - 1 : 1)) % count] ?? 'all';
}

export type WorkspaceSearchFieldKind = 'title' | 'project' | 'id' | 'body' | 'tool';

export interface WorkspaceSearchField {
  field: WorkspaceSearchFieldKind;
  text: string;
}

export interface WorkspaceSearchDoc {
  conversationId: string;
  projectId: string;
  projectName: string;
  title: string;
  lastActiveAt: number;
  archived?: boolean;
  isDraftEmpty?: boolean;
  isCurrent?: boolean;
  parentConversationId?: string;
  coworkerId?: string;
  sideQuestionParentId?: string;
  fields: WorkspaceSearchField[];
}

export interface WorkspaceSearchHit {
  conversationId: string;
  projectId: string;
  title: string;
  field: WorkspaceSearchFieldKind;
  snippet: string;
  nearby?: string[];
  isCurrent?: boolean;
  archived?: boolean;
  parentConversationId?: string;
  coworkerId?: string;
  sideQuestionParentId?: string;
  /** 供跨类型 Top Hits 竞价的相关性分值 */
  score?: number;
}

export interface WorkspaceSearchOptions {
  /** 当前项目 id：用于 'project' 范围过滤，以及排序时区分「当前项目正文 > 其他项目正文」。 */
  currentProjectId: string;
  scope: WorkspaceSearchScope;
  /** 结果上限，默认 50。 */
  limit?: number;
}

export const WORKSPACE_SEARCH_RESULT_LIMIT = 50;
export const WORKSPACE_SEARCH_SNIPPET_MAX_LENGTH = 160;

const FIELD_PRIORITY: WorkspaceSearchFieldKind[] = ['title', 'project', 'id', 'body', 'tool'];
const TOKEN_RE = /[\p{Letter}\p{Number}]+/gu;
const CJK_RE = /[\u3400-\u9fff]/u;
const TOKEN_CHAR_RE = /^[\p{Letter}\p{Number}]$/u;
const SENTENCE_RE = /[^.!?。？！]+[.!?。？！]?/g;

function tokenize(text: string): string[] {
  return text.toLowerCase().match(TOKEN_RE) ?? [];
}

function isCjkToken(token: string): boolean {
  return CJK_RE.test(token);
}

function queryTokens(query: string): string[] {
  return tokenize(query);
}

function isTokenCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 128) {
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }
  const cp = text.codePointAt(index);
  return cp !== undefined && TOKEN_CHAR_RE.test(String.fromCodePoint(cp));
}

function isTokenCharBefore(text: string, index: number): boolean {
  if (index <= 0) return false;
  let i = index - 1;
  const code = text.charCodeAt(i);
  if (code >= 0xdc00 && code <= 0xdfff && i > 0) i -= 1;
  return isTokenCharAt(text, i);
}

function isCamelBoundaryAt(original: string, index: number): boolean {
  if (index <= 0 || index >= original.length) return false;
  const prev = original.charCodeAt(index - 1);
  const curr = original.charCodeAt(index);
  const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
  const currUpper = curr >= 65 && curr <= 90;
  return prevLowerOrDigit && currUpper;
}

function findTokenPrefixIndex(lower: string, token: string, original?: string): number {
  let index = lower.indexOf(token);
  while (index >= 0) {
    if (!isTokenCharBefore(lower, index)) return index;
    if (original && original.length === lower.length && isCamelBoundaryAt(original, index)) {
      return index;
    }
    index = lower.indexOf(token, index + 1);
  }
  return -1;
}

function camelAcronymStartIndex(original: string, token: string): number {
  if (token.length < 2 || isCjkToken(token)) return -1;
  let start = -1;
  let ti = 0;
  for (let i = 0; i < original.length && ti < token.length; i++) {
    const isBoundary = i === 0 || !isTokenCharBefore(original, i) || isCamelBoundaryAt(original, i);
    if (!isBoundary) continue;
    if (original[i].toLowerCase() === token[ti]) {
      if (ti === 0) start = i;
      ti += 1;
    }
  }
  return ti === token.length ? start : -1;
}

function camelAcronymMatches(original: string, token: string): boolean {
  return camelAcronymStartIndex(original, token) >= 0;
}

function tokenMatchesField(lower: string, original: string, token: string): boolean {
  if (isCjkToken(token)) return lower.includes(token);
  if (findTokenPrefixIndex(lower, token, original) >= 0) return true;
  return camelAcronymMatches(original, token);
}

function fieldMatchesLower(lower: string, tokens: string[], original = lower): boolean {
  if (tokens.length === 0) return false;
  return tokens.every((token) => tokenMatchesField(lower, original, token));
}

function fieldMatches(text: string, tokens: string[]): boolean {
  return fieldMatchesLower(text.toLowerCase(), tokens, text);
}

function inScope(doc: WorkspaceSearchDoc, options: WorkspaceSearchOptions): boolean {
  if (doc.isDraftEmpty) return false;
  if (options.scope === 'project') {
    return doc.projectId === options.currentProjectId && !doc.archived;
  }
  if (options.scope === 'all') return !doc.archived;
  return true;
}

/** 按与 fieldMatches 相同的规则切出命中段：拉丁词按词首前缀，中文按子串。 */
export function highlightWorkspaceMatches(
  text: string,
  query: string
): Array<{ text: string; match: boolean }> {
  const lower = text.toLowerCase();
  const tokens = queryTokens(query);
  if (tokens.length === 0 || lower.length !== text.length) return [{ text, match: false }];
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    if (isCjkToken(token)) {
      for (let index = lower.indexOf(token); index >= 0; index = lower.indexOf(token, index + 1)) {
        ranges.push([index, index + token.length]);
      }
      continue;
    }
    for (let index = lower.indexOf(token); index >= 0; index = lower.indexOf(token, index + 1)) {
      if (!isTokenCharBefore(lower, index) || isCamelBoundaryAt(text, index)) {
        ranges.push([index, index + token.length]);
      }
    }
  }
  if (ranges.length === 0) return [{ text, match: false }];
  ranges.sort((a, b) => a[0] - b[0]);
  const parts: Array<{ text: string; match: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    if (from > cursor) parts.push({ text: text.slice(cursor, from), match: false });
    const last = parts.at(-1);
    if (last?.match && from === cursor) last.text += text.slice(from, end);
    else parts.push({ text: text.slice(from, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

function firstMatchIndexLower(text: string, lower: string, tokens: string[]): number {
  let best = -1;
  for (const token of tokens) {
    let index: number;
    if (isCjkToken(token)) {
      index = lower.indexOf(token);
    } else {
      index = findTokenPrefixIndex(lower, token, text);
      if (index < 0) index = camelAcronymStartIndex(text, token);
    }
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  return best;
}

function snippetOf(text: string, lower: string, tokens: string[]): string {
  if (text.length <= WORKSPACE_SEARCH_SNIPPET_MAX_LENGTH) return text;
  const index = Math.max(0, firstMatchIndexLower(text, lower, tokens));
  const start = Math.min(index, Math.max(0, text.length - WORKSPACE_SEARCH_SNIPPET_MAX_LENGTH));
  return text.slice(start, start + WORKSPACE_SEARCH_SNIPPET_MAX_LENGTH);
}

function nearbyOf(text: string, lower: string, tokens: string[]): string[] | undefined {
  const matchIndex = firstMatchIndexLower(text, lower, tokens);
  if (matchIndex < 0) return undefined;
  // 只切命中点附近窗口，避免对 200MB 正文做整段切句/分配
  const windowRadius = 8192;
  const windowStart = Math.max(0, matchIndex - windowRadius);
  const windowEnd = Math.min(text.length, matchIndex + windowRadius);
  const windowText = text.slice(windowStart, windowEnd);
  const sentences: Array<{ text: string; start: number; end: number }> = [];
  SENTENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null = SENTENCE_RE.exec(windowText);
  while (match !== null) {
    const part = match[0].trim();
    if (part) {
      sentences.push({ text: part, start: match.index, end: match.index + match[0].length });
    }
    match = SENTENCE_RE.exec(windowText);
  }
  if (sentences.length <= 1) return undefined;
  const localMatch = matchIndex - windowStart;
  let index = sentences.findIndex(
    (sentence) => localMatch >= sentence.start && localMatch < sentence.end
  );
  if (index < 0) {
    index = sentences.findIndex((sentence) => fieldMatches(sentence.text, tokens));
  }
  if (index < 0) return undefined;
  const nearby = [
    sentences[index - 1]?.text,
    sentences[index - 2]?.text,
    sentences[index + 1]?.text,
    sentences[index + 2]?.text,
  ];
  const nonEmpty = nearby.filter((part): part is string => Boolean(part));
  return nonEmpty.length > 0 ? nonEmpty : undefined;
}

function matchRank(
  doc: WorkspaceSearchDoc,
  field: WorkspaceSearchFieldKind,
  query: string,
  currentProjectId: string
): number {
  if (doc.title.trim().toLowerCase() === query.trim().toLowerCase()) return 0;
  if (field === 'title') return 1;
  return doc.projectId === currentProjectId ? 2 : 3;
}

export interface PreparedWorkspaceSearchField {
  field: WorkspaceSearchFieldKind;
  text: string;
  lower: string;
}

export interface PreparedWorkspaceSearchDoc {
  doc: WorkspaceSearchDoc;
  fields: PreparedWorkspaceSearchField[];
}

/** 预计算展示文本与 lowercase，供同文档多次查询复用（Main 缓存按路径+mtime+size 保存） */
export function prepareWorkspaceSearchDoc(doc: WorkspaceSearchDoc): PreparedWorkspaceSearchDoc {
  const fields: PreparedWorkspaceSearchField[] = new Array(doc.fields.length);
  for (let i = 0; i < doc.fields.length; i++) {
    const field = doc.fields[i];
    const text = field.field === 'body' ? quotesAsMarkdown(field.text) : field.text;
    fields[i] = { field: field.field, text, lower: text.toLowerCase() };
  }
  return { doc, fields };
}

function pickPreparedField(
  prepared: PreparedWorkspaceSearchDoc,
  tokens: string[],
  query: string
): PreparedWorkspaceSearchField | undefined {
  const idPrefix = query.trim().toLowerCase();
  for (const kind of FIELD_PRIORITY) {
    for (const field of prepared.fields) {
      if (field.field !== kind) continue;
      const matched =
        kind === 'id'
          ? field.lower.startsWith(idPrefix)
          : fieldMatchesLower(field.lower, tokens, field.text);
      if (matched) return field;
    }
  }
  // 多词跨字段组合命中（例如「项目名 + 标题/正文关键词」）
  if (tokens.length >= 2) {
    const searchable = prepared.fields.filter((f) => f.field !== 'id');
    const allCovered = tokens.every((token) =>
      searchable.some((field) => tokenMatchesField(field.lower, field.text, token))
    );
    if (allCovered) {
      for (const kind of FIELD_PRIORITY) {
        if (kind === 'id') continue;
        const hitField = searchable.find(
          (field) =>
            field.field === kind &&
            tokens.some((token) => tokenMatchesField(field.lower, field.text, token))
        );
        if (hitField) return hitField;
      }
    }
  }
  return undefined;
}

type RankedHit = WorkspaceSearchHit & { rank: number; lastActiveAt: number };

function rankedHit(
  doc: WorkspaceSearchDoc,
  match: Pick<WorkspaceSearchHit, 'field' | 'snippet' | 'nearby'>,
  query: string,
  currentProjectId: string
): RankedHit {
  const rank = matchRank(doc, match.field, query, currentProjectId);
  const score = rank === 0 ? 120 : rank === 1 ? 92 : rank === 2 ? 64 : 48;
  return {
    conversationId: doc.conversationId,
    projectId: doc.projectId,
    title: doc.title,
    field: match.field,
    snippet: match.snippet,
    ...(match.nearby ? { nearby: match.nearby } : {}),
    ...(doc.isCurrent ? { isCurrent: true } : {}),
    ...(doc.archived ? { archived: true } : {}),
    ...(doc.parentConversationId ? { parentConversationId: doc.parentConversationId } : {}),
    ...(doc.coworkerId ? { coworkerId: doc.coworkerId } : {}),
    ...(doc.sideQuestionParentId ? { sideQuestionParentId: doc.sideQuestionParentId } : {}),
    score,
    rank,
    lastActiveAt: doc.lastActiveAt,
  };
}

function sortAndLimit(hits: RankedHit[], limit = WORKSPACE_SEARCH_RESULT_LIMIT) {
  hits.sort((left, right) => left.rank - right.rank || right.lastActiveAt - left.lastActiveAt);
  return hits.slice(0, limit).map(({ rank: _rank, lastActiveAt: _lastActiveAt, ...hit }) => hit);
}

/**
 * 对本机工作台会话投影做检索排序。
 */
export function searchPreparedWorkspaceDocs(
  docs: readonly PreparedWorkspaceSearchDoc[],
  query: string,
  options: WorkspaceSearchOptions,
  signal?: AbortSignal
): WorkspaceSearchHit[] {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];

  const hits: RankedHit[] = [];
  for (const prepared of docs) {
    signal?.throwIfAborted?.();
    const doc = prepared.doc;
    if (!inScope(doc, options)) continue;
    const field = pickPreparedField(prepared, tokens, query);
    if (!field) continue;
    const nearby = nearbyOf(field.text, field.lower, tokens);
    hits.push(
      rankedHit(
        doc,
        {
          field: field.field,
          snippet: snippetOf(field.text, field.lower, tokens),
          nearby,
        },
        query,
        options.currentProjectId
      )
    );
  }
  return sortAndLimit(hits, options.limit);
}

export function searchWorkspace(
  docs: WorkspaceSearchDoc[],
  query: string,
  options: WorkspaceSearchOptions,
  signal?: AbortSignal
): WorkspaceSearchHit[] {
  return searchPreparedWorkspaceDocs(docs.map(prepareWorkspaceSearchDoc), query, options, signal);
}

/**
 * 合并本地热命中与 Main 冷命中（冷命中只补未加载的正文）。
 * 会话元数据以本地投影 docs 为准；投影里没有的会话打不开，丢弃。同一会话热命中优先。
 */
export function mergeWorkspaceHits(
  docs: WorkspaceSearchDoc[],
  hot: WorkspaceSearchHit[],
  cold: WorkspaceSearchHit[],
  query: string,
  options: WorkspaceSearchOptions
): WorkspaceSearchHit[] {
  const byId = new Map(docs.map((doc) => [doc.conversationId, doc] as const));
  const hits = new Map<string, RankedHit>();
  for (const hit of [...hot, ...cold]) {
    const doc = byId.get(hit.conversationId);
    if (!doc || hits.has(hit.conversationId) || !inScope(doc, options)) continue;
    hits.set(hit.conversationId, rankedHit(doc, hit, query, options.currentProjectId));
  }
  return sortAndLimit([...hits.values()], options.limit);
}
