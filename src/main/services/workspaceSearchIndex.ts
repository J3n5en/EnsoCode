import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  type PreparedWorkspaceSearchDoc,
  type PreparedWorkspaceSearchField,
  prepareWorkspaceSearchDoc,
  searchPreparedWorkspaceDocs,
  type WorkspaceSearchDoc,
  type WorkspaceSearchHit,
} from '@shared/workspaceSearch';
import type { WorkspaceSearchQueryRequest } from '@shared/workspaceSearchQuery';

export interface ListedSessionInfo {
  path: string;
  name?: string;
  firstMessage: string;
  allMessagesText: string;
  modified: Date;
}

export interface WorkspaceSearchReadyRow {
  conversationId: string;
  projectId: string;
  projectName: string;
  sessionFile: string;
  archived?: boolean;
}

export interface WorkspaceSearchIndexDeps {
  sessionDir: string;
  listReady: () => WorkspaceSearchReadyRow[];
  listSessions?: (sessionDir: string, signal?: AbortSignal) => Promise<ListedSessionInfo[]>;
  resolvePath?: (value: string) => string;
}

interface CachedWorkspaceSession {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  info: ListedSessionInfo;
  bodyField?: PreparedWorkspaceSearchField;
  lastAccessSeq: number;
}

const CACHE_IDLE_CLEAR_MS = 5 * 60 * 1000;
const MAX_CACHED_SESSIONS = 1024;
const sessionCache = new Map<string, CachedWorkspaceSession>();
let cacheAccessSeq = 0;
let cacheIdleTimer: ReturnType<typeof setTimeout> | undefined;

function touchCacheIdleTimer(): void {
  if (cacheIdleTimer) clearTimeout(cacheIdleTimer);
  cacheIdleTimer = setTimeout(() => {
    cacheIdleTimer = undefined;
    clearWorkspaceSearchCache();
  }, CACHE_IDLE_CLEAR_MS);
  cacheIdleTimer.unref?.();
}

function evictOldestCachedSession(): void {
  let oldestKey: string | undefined;
  let oldestSeq = Number.POSITIVE_INFINITY;
  for (const [key, value] of sessionCache) {
    if (value.lastAccessSeq < oldestSeq) {
      oldestSeq = value.lastAccessSeq;
      oldestKey = key;
    }
  }
  if (oldestKey !== undefined) sessionCache.delete(oldestKey);
}

export function clearWorkspaceSearchCache(): void {
  if (cacheIdleTimer) {
    clearTimeout(cacheIdleTimer);
    cacheIdleTimer = undefined;
  }
  sessionCache.clear();
  cacheAccessSeq = 0;
}

function resolveDefault(value: string): string {
  return path.resolve(value);
}

export function buildColdSearchDocs(
  ready: WorkspaceSearchReadyRow[],
  infos: ListedSessionInfo[],
  sessionDir: string,
  resolve = resolveDefault
): WorkspaceSearchDoc[] {
  const root = resolve(sessionDir);
  const byPath = new Map(infos.map((info) => [resolve(info.path), info] as const));
  const docs: WorkspaceSearchDoc[] = [];
  for (const row of ready) {
    const file = resolve(row.sessionFile);
    if (!(file === root || file.startsWith(`${root}${path.sep}`))) continue;
    const info = byPath.get(file);
    if (!info) continue;
    const title = info.name?.trim() || info.firstMessage.trim() || row.conversationId;
    docs.push({
      conversationId: row.conversationId,
      projectId: row.projectId,
      projectName: row.projectName,
      title,
      lastActiveAt: info.modified.getTime(),
      // 标题/项目名/id 以 renderer 投影为准，冷索引只补未加载的正文
      fields: [{ field: 'body', text: info.allMessagesText }],
    });
  }
  return docs;
}

function extractTextContent(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join(' ');
}

async function readSessionInfo(
  filePath: string,
  stat: fs.Stats,
  signal?: AbortSignal
): Promise<ListedSessionInfo | null> {
  let header: Record<string, unknown> | null = null;
  let name: string | undefined;
  let firstMessage = '';
  const allMessages: string[] = [];
  let lastActivityTime: number | undefined;
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      if (!header) {
        if (entry.type !== 'session') return null;
        header = entry;
        continue;
      }
      if (entry.type === 'session_info') {
        const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
        name = rawName || undefined;
        continue;
      }
      if (entry.type !== 'message') continue;
      const message = entry.message as Record<string, unknown> | undefined;
      if (!message || typeof message !== 'object') continue;
      const role = message.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const textContent = extractTextContent(message);
      if (!textContent) continue;
      const msgTimestamp = message.timestamp;
      let activityTime: number | undefined;
      if (typeof msgTimestamp === 'number') activityTime = msgTimestamp;
      else if (typeof entry.timestamp === 'string') {
        const parsed = Date.parse(entry.timestamp);
        if (Number.isFinite(parsed)) activityTime = parsed;
      }
      if (typeof activityTime === 'number') {
        lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
      }
      allMessages.push(textContent);
      if (!firstMessage && role === 'user') firstMessage = textContent;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!header) return null;
  const headerTime = typeof header.timestamp === 'string' ? Date.parse(header.timestamp) : NaN;
  const modified =
    typeof lastActivityTime === 'number' && lastActivityTime > 0
      ? new Date(lastActivityTime)
      : Number.isFinite(headerTime)
        ? new Date(headerTime)
        : stat.mtime;
  return {
    path: filePath,
    name,
    firstMessage: firstMessage || '(no messages)',
    allMessagesText: allMessages.join(' '),
    modified,
  };
}

async function listSessionsCached(
  sessionDir: string,
  signal?: AbortSignal,
  allowedPaths?: ReadonlySet<string>
): Promise<ListedSessionInfo[]> {
  let files: string[];
  if (allowedPaths) {
    files = [...allowedPaths].sort((a, b) => b.localeCompare(a));
  } else {
    try {
      files = (await fs.promises.readdir(sessionDir))
        .filter((file) => file.endsWith('.jsonl'))
        .sort((a, b) => b.localeCompare(a))
        .map((file) => path.resolve(path.join(sessionDir, file)));
    } catch {
      return [];
    }
  }
  const infos: ListedSessionInfo[] = [];
  for (const entry of files) {
    signal?.throwIfAborted();
    const filePath = path.isAbsolute(entry)
      ? path.resolve(entry)
      : path.resolve(path.join(sessionDir, entry));
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let cached = sessionCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino
    ) {
      cached.lastAccessSeq = ++cacheAccessSeq;
      touchCacheIdleTimer();
      infos.push(cached.info);
      continue;
    }
    let info: ListedSessionInfo | null;
    try {
      info = await readSessionInfo(filePath, stat, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      continue;
    }
    if (!info) continue;
    cached = {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      info,
      lastAccessSeq: ++cacheAccessSeq,
    };
    if (!sessionCache.has(filePath) && sessionCache.size >= MAX_CACHED_SESSIONS) {
      evictOldestCachedSession();
    }
    sessionCache.set(filePath, cached);
    touchCacheIdleTimer();
    infos.push(info);
  }
  infos.sort((a, b) => b.modified.getTime() - a.modified.getTime());
  return infos;
}

function readyRowInScope(
  row: WorkspaceSearchReadyRow,
  request: WorkspaceSearchQueryRequest
): boolean {
  if (request.scope === 'project') {
    return row.projectId === request.currentProjectId && !row.archived;
  }
  if (request.scope === 'all') return !row.archived;
  return true;
}

export async function queryWorkspaceSearchIndex(
  request: WorkspaceSearchQueryRequest,
  deps: WorkspaceSearchIndexDeps,
  signal?: AbortSignal
): Promise<WorkspaceSearchHit[]> {
  const resolve = deps.resolvePath ?? resolveDefault;
  const root = resolve(deps.sessionDir);
  const excluded = request.excludeConversationIds
    ? new Set(request.excludeConversationIds)
    : undefined;
  const ready = deps.listReady().filter((row) => {
    if (!readyRowInScope(row, request)) return false;
    if (excluded?.has(row.conversationId)) return false;
    return true;
  });
  const allowedPaths = new Set<string>();
  for (const row of ready) {
    const file = resolve(row.sessionFile);
    if (file === root || file.startsWith(`${root}${path.sep}`)) allowedPaths.add(file);
  }
  if (ready.length === 0 || allowedPaths.size === 0) return [];
  const infos = deps.listSessions
    ? await deps.listSessions(deps.sessionDir, signal)
    : await listSessionsCached(deps.sessionDir, signal, allowedPaths);
  signal?.throwIfAborted();
  const byPath = new Map(infos.map((info) => [resolve(info.path), info] as const));
  const preparedDocs: PreparedWorkspaceSearchDoc[] = [];
  let processed = 0;
  for (const row of ready) {
    signal?.throwIfAborted();
    if (processed > 0 && processed % 4 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    processed += 1;
    const file = resolve(row.sessionFile);
    if (!(file === root || file.startsWith(`${root}${path.sep}`))) continue;
    const info = byPath.get(file);
    if (!info) continue;
    const title = info.name?.trim() || info.firstMessage.trim() || row.conversationId;
    const doc: WorkspaceSearchDoc = {
      conversationId: row.conversationId,
      projectId: row.projectId,
      projectName: row.projectName,
      title,
      lastActiveAt: info.modified.getTime(),
      fields: [{ field: 'body', text: info.allMessagesText }],
    };
    const cached = sessionCache.get(file);
    if (cached && cached.info === info) {
      if (!cached.bodyField) {
        const prepared = prepareWorkspaceSearchDoc(doc);
        cached.bodyField = prepared.fields[0];
        preparedDocs.push(prepared);
      } else {
        preparedDocs.push({ doc, fields: [cached.bodyField] });
      }
    } else {
      preparedDocs.push(prepareWorkspaceSearchDoc(doc));
    }
  }
  return searchPreparedWorkspaceDocs(
    preparedDocs,
    request.query,
    { currentProjectId: request.currentProjectId, scope: request.scope },
    signal
  );
}
