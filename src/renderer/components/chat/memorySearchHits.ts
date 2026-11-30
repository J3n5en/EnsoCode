import {
  inferCategoryFromRelPath,
  MEMORY_V2_CATEGORIES,
  type MemoryV2Category,
} from '@shared/memory/v2';

export interface MemorySearchHit {
  id: string;
  title: string;
  content: string;
  unitType: string | null;
  space: 'global' | 'project' | null;
  /** 原始相关度（v1 向量余弦 / v2 FTS5 BM25 分值）；没有时为 null */
  relevance: number | null;
  /** v2 主题相对路径（例如 `decisions/storage.md`） */
  path?: string;
  /** v2 一句话摘要 */
  abstract?: string;
  /** v2 双语关键词 */
  keywords?: string[];
  /** v2 语义分类 */
  category?: MemoryV2Category;
}

/** memory_capture（v1）：写入的那条，或未写入时挡住它的相似记忆 */
export type MemoryCaptureView =
  | { written: true; deduplicated: boolean; memory: MemorySearchHit }
  | { written: false; candidates: MemorySearchHit[] };

/** memory_read（v2）：按路径直读专题 Markdown 笔记 */
export type MemoryReadView =
  | {
      found: true;
      id: string;
      path: string;
      title: string;
      abstract: string;
      content: string;
      category: MemoryV2Category;
      space: 'global' | 'project' | null;
      keywords: string[];
      source: string | null;
      updatedAt: string | null;
    }
  | { found: false; path: string };

/** memory_write（v2）：新建 / 原地覆写 / Tombstone 删除 / 拦截 */
export type MemoryWriteView =
  | {
      status: 'created';
      id: string;
      path: string;
      title: string;
      content: string | null;
      category: MemoryV2Category;
      space: 'global' | 'project' | null;
    }
  | {
      status: 'updated';
      id: string;
      path: string;
      title: string;
      content: string | null;
      category: MemoryV2Category;
      space: 'global' | 'project' | null;
    }
  | {
      status: 'deleted';
      path: string;
      space: 'global' | 'project' | null;
      snapshotInvalidated: boolean;
    }
  | {
      status: 'not_found';
      path: string;
      space: 'global' | 'project' | null;
      snapshotInvalidated: boolean;
    }
  | {
      status: 'blocked';
      error: string;
    };

/** session_search（v2）：L2 原始历史会话回溯片段 */
export interface SessionSearchHitView {
  sessionId: string;
  projectId: string | null;
  role: 'user' | 'assistant';
  snippet: string;
  entryId?: string;
  timestamp?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isCategory(value: unknown): value is MemoryV2Category {
  return typeof value === 'string' && (MEMORY_V2_CATEGORIES as readonly string[]).includes(value);
}

function parseSpace(spaceId: unknown): 'global' | 'project' | null {
  if (spaceId === 'global') return 'global';
  if (
    typeof spaceId === 'string' &&
    (spaceId.startsWith('proj:') || spaceId.startsWith('project:'))
  ) {
    return 'project';
  }
  return null;
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

function parseRecord(output: string | null): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed: unknown = JSON.parse(output);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseHits(
  list: unknown,
  relevanceKey: 'relevance' | 'similarity' | 'score'
): MemorySearchHit[] | null {
  if (!Array.isArray(list)) return null;
  const hits: MemorySearchHit[] = [];
  for (const raw of list) {
    if (
      !isRecord(raw) ||
      typeof raw.id !== 'string' ||
      !raw.id ||
      typeof raw.title !== 'string' ||
      typeof raw.content !== 'string'
    ) {
      return null;
    }
    const { spaceId, [relevanceKey]: relevance } = raw;
    const relPath = typeof raw.path === 'string' && raw.path ? raw.path : undefined;
    const category = isCategory(raw.category)
      ? raw.category
      : relPath
        ? inferCategoryFromRelPath(relPath)
        : undefined;
    const keywords = parseStringArray(raw.keywords);
    const abstract = typeof raw.abstract === 'string' && raw.abstract ? raw.abstract : undefined;

    hits.push({
      id: raw.id,
      title: raw.title,
      content: raw.content,
      unitType:
        typeof raw.unitType === 'string' && raw.unitType ? raw.unitType : (category ?? null),
      space: parseSpace(spaceId),
      relevance: typeof relevance === 'number' && Number.isFinite(relevance) ? relevance : null,
      ...(relPath ? { path: relPath } : {}),
      ...(abstract ? { abstract } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(category ? { category } : {}),
    });
  }
  return hits;
}

/**
 * memory_search 输出 → 命中列表（同时兼容 v2 `{ hits }` 与旧版 v1 `{ results }`）；
 * 形状不符返回 null，由调用方回退原文。
 */
export function parseMemorySearchHits(output: string | null): MemorySearchHit[] | null {
  const parsed = parseRecord(output);
  if (!parsed) return null;
  if ('hits' in parsed) return parseHits(parsed.hits, 'score');
  return parseHits(parsed.results, 'relevance');
}

/** memory_capture（v1）输出 → 展示模型；写入回执不带正文，正文取自调用参数 */
export function parseMemoryCapture(
  output: string | null,
  content: string | undefined
): MemoryCaptureView | null {
  const parsed = parseRecord(output);
  if (parsed?.status === 'candidates_found') {
    const candidates = parseHits(parsed.candidates, 'similarity');
    return candidates ? { written: false, candidates } : null;
  }
  if (parsed?.status !== 'inserted' || !isRecord(parsed.memory) || !content) return null;
  const memory = parseHits([{ ...parsed.memory, content }], 'relevance')?.[0];
  return memory ? { written: true, deduplicated: parsed.deduplicated === true, memory } : null;
}

/** memory_read（v2）输出 → 展示模型 */
export function parseMemoryRead(output: string | null): MemoryReadView | null {
  const parsed = parseRecord(output);
  if (!parsed || typeof parsed.found !== 'boolean') return null;
  const relPath = typeof parsed.path === 'string' ? parsed.path : '';
  if (!parsed.found) {
    return relPath ? { found: false, path: relPath } : null;
  }
  if (
    typeof parsed.id !== 'string' ||
    !parsed.id ||
    typeof parsed.title !== 'string' ||
    typeof parsed.content !== 'string'
  ) {
    return null;
  }
  return {
    found: true,
    id: parsed.id,
    path: relPath || parsed.id,
    title: parsed.title,
    abstract: typeof parsed.abstract === 'string' ? parsed.abstract : '',
    content: parsed.content,
    category: inferCategoryFromRelPath(relPath),
    space: parseSpace(parsed.spaceId),
    keywords: parseStringArray(parsed.keywords),
    source: typeof parsed.source === 'string' && parsed.source ? parsed.source : null,
    updatedAt: typeof parsed.updatedAt === 'string' && parsed.updatedAt ? parsed.updatedAt : null,
  };
}

/** memory_write（v2）输出 → 展示模型（正文取自调用参数） */
export function parseMemoryWrite(
  output: string | null,
  content: string | undefined
): MemoryWriteView | null {
  const parsed = parseRecord(output);
  if (!parsed || typeof parsed.status !== 'string') return null;
  const status = parsed.status;
  if (status === 'created' || status === 'updated') {
    if (
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      typeof parsed.path !== 'string' ||
      !parsed.path ||
      typeof parsed.title !== 'string'
    ) {
      return null;
    }
    return {
      status,
      id: parsed.id,
      path: parsed.path,
      title: parsed.title,
      content: typeof content === 'string' && content.trim() ? content.trim() : null,
      category: inferCategoryFromRelPath(parsed.path),
      space: parseSpace(parsed.spaceId),
    };
  }
  if (status === 'deleted' || status === 'not_found') {
    if (typeof parsed.path !== 'string' || !parsed.path) return null;
    return {
      status,
      path: parsed.path,
      space: parseSpace(parsed.spaceId),
      snapshotInvalidated: parsed.snapshotInvalidated === true,
    };
  }
  if (typeof parsed.error === 'string' && parsed.error.trim()) {
    return { status: 'blocked', error: parsed.error.trim() };
  }
  return null;
}

/** session_search（v2）输出 → L2 历史对话片段列表 */
export function parseSessionSearchHits(output: string | null): SessionSearchHitView[] | null {
  const parsed = parseRecord(output);
  if (!parsed || !Array.isArray(parsed.hits)) return null;
  const out: SessionSearchHitView[] = [];
  for (const raw of parsed.hits) {
    if (
      !isRecord(raw) ||
      typeof raw.sessionId !== 'string' ||
      !raw.sessionId ||
      (raw.role !== 'user' && raw.role !== 'assistant') ||
      typeof raw.snippet !== 'string'
    ) {
      return null;
    }
    out.push({
      sessionId: raw.sessionId,
      projectId: typeof raw.projectId === 'string' && raw.projectId ? raw.projectId : null,
      role: raw.role,
      snippet: raw.snippet,
      ...(typeof raw.entryId === 'string' && raw.entryId ? { entryId: raw.entryId } : {}),
      ...(typeof raw.timestamp === 'string' && raw.timestamp ? { timestamp: raw.timestamp } : {}),
    });
  }
  return out;
}
