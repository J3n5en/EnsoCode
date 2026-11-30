import fs from 'node:fs';
import path from 'node:path';
import type { SessionSearchHit } from '@shared/memory/v2';
import { parseSearchQuery, passesRelevanceGate } from './fts';

const MAX_FILES_SCANNED = 60;
const MAX_FILE_BYTES = 1_500_000;
const SNIPPET_RADIUS = 160;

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

function collectRecentJsonlFiles(rootDir: string): { file: string; mtimeMs: number }[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: { file: string; mtimeMs: number }[] = [];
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
        try {
          const st = fs.statSync(full);
          if (st.size > 0 && st.size <= MAX_FILE_BYTES) {
            found.push({ file: full, mtimeMs: st.mtimeMs });
          }
        } catch {}
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, MAX_FILES_SCANNED);
}

/**
 * L2 原始会话证据检索：只读扫描 EnsoCode 已落盘的 sessions/*.jsonl，不重复存储流水账。
 * 供 Agent 通过 `session_search` 溯源，也供 Dreaming Stage 2 核验原始上下文。
 */
export function searchSessionTranscripts(opts: {
  sessionsDir: string;
  query: string;
  allowedFiles?: readonly { sessionId: string; projectId: string | null; filePath: string }[];
  limit?: number;
}): SessionSearchHit[] {
  const parsed = parseSearchQuery(opts.query);
  if (parsed.substantiveTerms.length === 0) return [];
  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  const root = path.resolve(opts.sessionsDir);

  const targets: { sessionId: string; projectId: string | null; filePath: string }[] =
    opts.allowedFiles
      ? opts.allowedFiles
          .filter((f) => {
            const resolved = path.resolve(f.filePath);
            return resolved.startsWith(`${root}${path.sep}`) && fs.existsSync(resolved);
          })
          .slice(0, MAX_FILES_SCANNED)
      : collectRecentJsonlFiles(root).map((f) => ({
          sessionId: path.basename(f.file, '.jsonl'),
          projectId: null,
          filePath: f.file,
        }));

  const scored: { hit: SessionSearchHit; score: number }[] = [];

  for (const target of targets) {
    let raw: string;
    try {
      raw = fs.readFileSync(target.filePath, 'utf8');
    } catch {
      continue;
    }
    // 先做一次整文件小写快速预检，避免逐行 JSON.parse
    const lowerRaw = raw.toLowerCase();
    if (!parsed.substantiveTerms.some((t) => lowerRaw.includes(t))) continue;

    for (const line of raw.split('\n')) {
      const candidate = extractTextFromJsonlLine(line);
      if (!candidate) continue;
      // 跳过注入的 <long_term_memory> 块，避免召回反馈环
      const cleaned = candidate.text
        .replace(/<long_term_memory>[\s\S]*?<\/long_term_memory>/g, '')
        .trim();
      if (!cleaned) continue;
      const gate = passesRelevanceGate(parsed.substantiveTerms, cleaned.toLowerCase());
      if (!gate.pass) continue;
      scored.push({
        score: gate.coverage * 10 + gate.matchedCount + (candidate.role === 'user' ? 0.5 : 0),
        hit: {
          sessionId: target.sessionId,
          projectId: target.projectId,
          role: candidate.role,
          snippet: makeSnippet(cleaned, parsed.substantiveTerms),
          entryId: candidate.entryId,
          timestamp: candidate.timestamp,
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.hit);
}
