import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { SessionSearchHit } from '@shared/memory/v2';
import { parseSearchQuery, passesRelevanceGate } from './fts';
import type { MemoryV2Store } from './store';

const SNIPPET_RADIUS = 160;

/** 单次检索的总预算：读满字节数或耗时任一即停，返回已找到的命中（新会话优先拿到预算） */
export interface SessionSearchBudget {
  maxBytes: number;
  maxMs: number;
}

const DEFAULT_BUDGET: SessionSearchBudget = { maxBytes: 64 * 1024 * 1024, maxMs: 3_000 };

export interface SessionSearchFile {
  sessionId: string;
  projectId: string | null;
  filePath: string;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  /** 预算耗尽提前停止：结果只覆盖较新的会话 */
  truncated: boolean;
}

interface JsonlMessageCandidate {
  role: 'user' | 'assistant';
  text: string;
  entryId?: string;
  timestamp?: string;
}

function extractTextFromJsonlLine(line: string): JsonlMessageCandidate | null {
  if (!line.trim()) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const msg =
    obj.type === 'message' && obj.message && typeof obj.message === 'object'
      ? (obj.message as Record<string, unknown>)
      : obj;
  const role = msg.role;
  if (role !== 'user' && role !== 'assistant') return null;

  let text = '';
  if (typeof msg.content === 'string') {
    text = msg.content;
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .filter(
        (p): p is { type?: string; text?: string } =>
          Boolean(p) && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
      )
      .map((p) => p.text ?? '')
      .join('\n');
  } else if (typeof obj.text === 'string') {
    text = obj.text;
  }
  text = text.trim();
  if (!text) return null;

  return {
    role,
    text,
    entryId: typeof obj.id === 'string' ? obj.id : undefined,
    timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
  };
}

function makeSnippet(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  let bestIdx = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx < 0) return text.slice(0, SNIPPET_RADIUS * 2);
  const start = Math.max(0, bestIdx - SNIPPET_RADIUS);
  const end = Math.min(text.length, bestIdx + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

function collectJsonlFiles(rootDir: string): SessionSearchFile[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: SessionSearchFile[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        found.push({
          sessionId: path.basename(entry.name, '.jsonl'),
          projectId: null,
          filePath: full,
        });
      }
    }
  }
  return found;
}

/** 限定在 sessionsDir 内、非空的文件，按 mtime 新→旧排序 */
function newestFirst(root: string, files: readonly SessionSearchFile[]): SessionSearchFile[] {
  const withTime: { file: SessionSearchFile; mtimeMs: number }[] = [];
  for (const f of files) {
    const resolved = path.resolve(f.filePath);
    if (!resolved.startsWith(`${root}${path.sep}`)) continue;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile() && st.size > 0) {
        withTime.push({ file: { ...f, filePath: resolved }, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return withTime.map((x) => x.file);
}

/** 已登记到这些 space 的会话文件（与 Dreaming 同口径：session_cursors.space_id） */
export function sessionFilesInSpaces(
  store: Pick<MemoryV2Store, 'db'>,
  spaceIds: readonly string[]
): SessionSearchFile[] {
  if (spaceIds.length === 0) return [];
  const rows = store.db
    .prepare(
      `SELECT session_id, space_id, session_file FROM session_cursors
       WHERE space_id IN (${spaceIds.map(() => '?').join(',')})`
    )
    .all(...spaceIds) as { session_id: string; space_id: string; session_file: string }[];
  return rows.map((r) => ({
    sessionId: r.session_id,
    projectId: r.space_id.startsWith('proj:') ? r.space_id.slice('proj:'.length) : null,
    filePath: r.session_file,
  }));
}

/**
 * L2 原始会话证据检索：只读扫描 EnsoCode 已落盘的 sessions/*.jsonl，不重复存储流水账。
 * 供 Agent 通过 `session_search` 溯源，也供 Dreaming Stage 2 核验原始上下文。
 * 大文件逐行流式读取；新会话优先，总字节/耗时预算耗尽即返回已有命中。
 * allowedFiles 缺省时扫描整个 sessionsDir（不分项目），模型侧调用必须传入限定集合。
 */
export async function searchSessionTranscripts(opts: {
  sessionsDir: string;
  query: string;
  allowedFiles?: readonly SessionSearchFile[];
  limit?: number;
  budget?: Partial<SessionSearchBudget>;
}): Promise<SessionSearchResult> {
  const parsed = parseSearchQuery(opts.query);
  if (parsed.substantiveTerms.length === 0) return { hits: [], truncated: false };
  const terms = parsed.substantiveTerms;
  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  const root = path.resolve(opts.sessionsDir);
  const budget = { ...DEFAULT_BUDGET, ...opts.budget };
  const targets = newestFirst(root, opts.allowedFiles ?? collectJsonlFiles(root));

  const scored: { hit: SessionSearchHit; score: number }[] = [];
  const startedAt = Date.now();
  let bytesRead = 0;
  const exhausted = () => bytesRead >= budget.maxBytes || Date.now() - startedAt >= budget.maxMs;
  let truncated = false;

  for (const target of targets) {
    if (exhausted()) {
      truncated = true;
      break;
    }
    const stream = fs.createReadStream(target.filePath, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let fileHits = 0;
    try {
      for await (const line of lines) {
        bytesRead += Buffer.byteLength(line) + 1;
        const hit = matchLine(line, terms, target);
        if (hit) {
          scored.push(hit);
          // 单个会话最多贡献 limit 条，够了就不再读它的剩余部分
          if (++fileHits >= limit) break;
        }
        if (exhausted()) {
          truncated = true;
          break;
        }
      }
    } catch {
      // 读失败的文件跳过，不影响其它会话
    } finally {
      lines.close();
      stream.destroy();
    }
    if (truncated) break;
  }

  scored.sort((a, b) => b.score - a.score);
  return { hits: scored.slice(0, limit).map((x) => x.hit), truncated };
}

function matchLine(
  line: string,
  terms: readonly string[],
  target: SessionSearchFile
): { hit: SessionSearchHit; score: number } | null {
  // 先做小写预检，避免对无关行 JSON.parse
  const lowerLine = line.toLowerCase();
  if (!terms.some((t) => lowerLine.includes(t))) return null;
  const candidate = extractTextFromJsonlLine(line);
  if (!candidate) return null;
  // 跳过注入的 <long_term_memory> 块，避免召回反馈环
  const cleaned = candidate.text
    .replace(/<long_term_memory>[\s\S]*?<\/long_term_memory>/g, '')
    .trim();
  if (!cleaned) return null;
  const gate = passesRelevanceGate(terms, cleaned.toLowerCase());
  if (!gate.pass) return null;
  return {
    score: gate.coverage * 10 + gate.matchedCount + (candidate.role === 'user' ? 0.5 : 0),
    hit: {
      sessionId: target.sessionId,
      projectId: target.projectId,
      role: candidate.role,
      snippet: makeSnippet(cleaned, terms),
      entryId: candidate.entryId,
      timestamp: candidate.timestamp,
    },
  };
}
