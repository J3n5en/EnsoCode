import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type YearArchiveExtras, yearProjectName } from '@shared/yearInReview/aggregate';
import { presentMs, type YearOwnSession } from '@shared/yearInReview/ownActivity';
import type {
  YearFirstMessage,
  YearPhraseStat,
  YearPromptEvolution,
  YearToolStat,
} from '@shared/yearInReview/types';
import { type UsageProjectAliases, usageProjectLabel } from '../usage/projectLabel';
import {
  extractTextContent,
  isLateNight,
  readSessionLines,
  sanitizeConversationText,
} from './archiveFile';
import { loadArchiveFiles } from './archiveFileCache';
import { humanTextOf } from './humanText';

export interface ArchivedSessionMeta {
  sessionId: string;
  filePath: string;
  project: string;
  /** 不是用户直接打字的会话（子代理、群聊成员、秘书派出） */
  delegated: boolean;
  startedAt: number;
  endedAt: number;
  /** 用户在场的时长，不是会话首尾相隔 */
  durationMs: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  lateNight: boolean;
  firstUserPreview: string;
}

export interface ArchivedUserUtterance {
  ts: number;
  sessionId: string;
  project: string;
  text: string;
  rawLength: number;
  lateNight: boolean;
  toolCalls: number;
}

export interface YearSessionArchive {
  year: number;
  sessions: ArchivedSessionMeta[];
  utterances: ArchivedUserUtterance[];
  extras: YearArchiveExtras;
}

function basename(cwd: unknown): string {
  if (typeof cwd !== 'string') return '';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatMonthDayTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 从用户短消息/句首提炼高频口头禅 */
export function extractTopPhrases(
  utterances: readonly ArchivedUserUtterance[],
  limit = 8
): YearPhraseStat[] {
  const counts = new Map<string, number>();
  for (const u of utterances) {
    const base = u.text.replace(/\[code\]/g, '').trim();
    if (!base) continue;
    // 取首句或短消息本身（2..18 字符最能体现真实口头禅）
    const firstClause = base.split(/[。！？!?\n,，;；]/)[0]?.trim() ?? '';
    const candidate = base.length <= 18 ? base : firstClause;
    if (candidate.length < 2 || candidate.length > 18) continue;
    if (/^[a-zA-Z0-9_./:-]+$/.test(candidate) && candidate.includes('/')) continue;
    const key = candidate.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([phrase, count]) => ({ phrase, count }));
}

/** 日志、代码、链接、路径：是粘贴的，不是说的 */
export const PASTED_RE = /[|{}<>=;]|\[code\]|https?:|\/\w+\/|\b(?:error|warn|info)\b/i;

function computePromptEvolution(
  utterances: readonly ArchivedUserUtterance[]
): YearPromptEvolution | null {
  if (utterances.length < 8) return null;
  const sorted = [...utterances].sort((a, b) => a.ts - b.ts);
  const sliceSize = Math.max(3, Math.floor(sorted.length * 0.25));
  const early = sorted.slice(0, sliceSize);
  const late = sorted.slice(-sliceSize);
  const avg = (list: ArchivedUserUtterance[]) =>
    Math.round(list.reduce((sum, u) => sum + Math.min(u.rawLength, 1200), 0) / list.length);
  const pickSample = (list: ArchivedUserUtterance[]) =>
    list.find((u) => u.rawLength >= 6 && u.rawLength <= 120 && !PASTED_RE.test(u.text))?.text ?? '';
  return {
    earlyAvgChars: avg(early),
    lateAvgChars: avg(late),
    earlySample: pickSample(early).slice(0, 140),
    lateSample: pickSample([...late].reverse()).slice(0, 140),
  };
}

/**
 * 扫描指定自然年的本机 session jsonl，构建只读检索档案（全部脱敏并剥离代码块）。
 * dispatchedFiles：秘书派出的会话文件名，正文是秘书写的，开头没有标记，只能由调用方告知。
 */
export async function scanYearSessionArchive(
  sessionsDir: string,
  year: number,
  projectAliases?: UsageProjectAliases,
  dispatchedFiles: ReadonlySet<string> = new Set()
): Promise<YearSessionArchive> {
  const sessions: ArchivedSessionMeta[] = [];
  const utterances: ArchivedUserUtterance[] = [];
  const toolCounts = new Map<string, number>();
  const folderNames = new Map<string, Set<string>>();
  const ownSessions: YearOwnSession[] = [];
  const seen = new Set<string>();

  for (const { filePath, parsed } of await loadArchiveFiles(sessionsDir)) {
    const stats = parsed.years[String(year)];
    if (!stats) continue;
    const { sessionId, cwd } = parsed;
    const folder = basename(cwd);
    const project = yearProjectName(usageProjectLabel(folder, cwd || undefined, projectAliases));
    if (project && folder && folder !== project) {
      folderNames.set(project, (folderNames.get(project) ?? new Set()).add(folder));
    }

    const dispatched = dispatchedFiles.has(path.basename(filePath));
    const own = dispatched
      ? []
      : parsed.utterances.filter((u) => {
          if (new Date(u.ts).getFullYear() !== year) return false;
          // 群消息会进每个成员的会话，分叉会话会带上原会话的消息：同一条只算一次
          const key = `${u.groupSeq ? `#${u.groupSeq}` : u.ts}:${u.text}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    for (const { ts, text, rawLength, toolCalls } of own) {
      const lateNight = isLateNight(ts);
      utterances.push({ ts, text, rawLength, toolCalls, sessionId, project, lateNight });
    }

    const sentAt = own.map((u) => u.ts).sort((a, b) => a - b);
    if (sentAt.length > 0) ownSessions.push({ sessionId, project, sentAt });

    let toolCalls = 0;
    for (const [name, count] of Object.entries(stats.toolCounts)) {
      toolCalls += count;
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + count);
    }

    sessions.push({
      sessionId,
      filePath,
      project,
      delegated: parsed.delegated || dispatched,
      startedAt: stats.startedAt,
      endedAt: stats.endedAt,
      durationMs: presentMs(sentAt),
      userMessages: own.length,
      assistantMessages: stats.assistantMessages,
      toolCalls,
      lateNight: sentAt.some(isLateNight),
      firstUserPreview: own[0]?.text ?? '',
    });
  }

  utterances.sort((a, b) => a.ts - b.ts);
  const firstU = utterances[0];
  const firstMessage: YearFirstMessage | null = firstU
    ? {
        ts: firstU.ts,
        dateLabel: formatDateTime(firstU.ts),
        project: firstU.project,
        text: firstU.text,
      }
    : null;

  const topTools: YearToolStat[] = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  const topPhrases = extractTopPhrases(utterances, 8);
  const promptEvolution = computePromptEvolution(utterances);

  return {
    year,
    sessions,
    utterances,
    extras: {
      firstMessage,
      topTools,
      topPhrases,
      promptEvolution,
      ownSessions,
      scannedSessionIds: sessions.map((s) => s.sessionId),
      projectFolders: Object.fromEntries([...folderNames].map(([k, v]) => [k, [...v]])),
    },
  };
}

/** 用户在场最久的几次会话。withOpening=false 时只给元数据，不含任何原话 */
export function longestSessions(archive: YearSessionArchive, limit: number, withOpening: boolean) {
  return archive.sessions
    .filter((s) => s.userMessages > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, limit)
    .map((s, i) => ({
      id: `s${i + 1}`,
      project: s.project || '(unknown)',
      date: formatMonthDayTime(s.startedAt),
      durationMin: Math.round(s.durationMs / 60_000),
      userMessages: s.userMessages,
      toolCalls: s.toolCalls,
      lateNight: s.lateNight,
      ...(withOpening ? { opening: s.firstUserPreview.slice(0, 100) } : {}),
    }));
}

export type LongestSession = ReturnType<typeof longestSessions>[number];

/** 某个时间点前后说了什么（已脱敏、剥离代码块）；会话或文件不在了返回空 */
export async function readAroundMoment(
  archive: YearSessionArchive,
  sessionId: string,
  aroundTs: number,
  maxChars: number
): Promise<Array<{ role: 'user' | 'assistant'; time: string; text: string }>> {
  const target = archive.sessions.find((s) => s.sessionId === sessionId);
  if (!target) return [];

  let raw: string;
  try {
    raw = await readFile(target.filePath, 'utf8');
  } catch {
    return [];
  }

  const turns: Array<{ role: 'user' | 'assistant'; ts: number; text: string }> = [];
  readSessionLines(raw, {
    message: ({ role, content, ts }) => {
      if (role !== 'user' && role !== 'assistant') return;
      if (role === 'user' && target.delegated) return;
      const body = extractTextContent(content);
      const text = sanitizeConversationText(role === 'user' ? humanTextOf(body) : body);
      if (!text || text === '[code]') return;
      turns.push({ role, ts: ts ?? target.startedAt, text });
    },
  });

  const at = Math.max(
    0,
    turns.findIndex((t) => t.ts >= aroundTs)
  );
  const picked: Array<{ role: 'user' | 'assistant'; time: string; text: string }> = [];
  let usedChars = 0;
  for (const t of turns.slice(Math.max(0, at - 2), at + 8)) {
    if (usedChars + t.text.length > maxChars && picked.length >= 2) break;
    picked.push({ role: t.role, time: formatMonthDayTime(t.ts), text: t.text });
    usedChars += t.text.length;
  }
  return picked;
}

/** 在全年里均匀取样，不能只取最后几条，否则故事里只剩年底 */
function spread<T>(list: readonly T[], count: number): T[] {
  if (list.length <= count) return [...list];
  return Array.from(
    { length: count },
    (_, i) => list[Math.floor(((i + 0.5) * list.length) / count)]
  );
}

const EXPRESSIVE_RE =
  /[!！?？]|求求|卧槽|终于|漂亮|丝滑|回滚|算了|别动|别重构|直接改|等等|为什么|最后一个|收工|again|finally|nice|awesome|wait|revert|don't touch|just fix/i;

/** 全年均匀取的深夜发言和带情绪的发言 */
export function sampleUserMessages(archive: YearSessionArchive) {
  const typed = archive.utterances.filter((u) => !PASTED_RE.test(u.text));
  const lateNight = typed.filter((u) => u.lateNight && u.text.length >= 4);
  const expressive = typed.filter(
    (u) => u.text.length >= 6 && u.text.length <= 120 && EXPRESSIVE_RE.test(u.text)
  );
  return {
    lateNight: spread(lateNight, 12).map(toSample),
    expressive: spread(expressive, 18).map(toSample),
  };
}

function toSample(u: ArchivedUserUtterance) {
  return {
    time: formatMonthDayTime(u.ts),
    project: u.project || '(unknown)',
    text: u.text.slice(0, 140),
  };
}
