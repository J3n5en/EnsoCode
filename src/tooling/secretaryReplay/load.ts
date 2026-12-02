import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SECRETARY_BRIEF_CUSTOM_TYPE } from '@shared/secretary/generation';
import { messageText } from '@shared/secretary/silence';
import type { InboundTurn } from '../secretaryAudit/types';
import type { Binary } from './types';

function byTime(a: InboundTurn, b: InboundTurn): number {
  return a.tsMs - b.tsMs || a.key.localeCompare(b.key);
}

export interface TurnIndex {
  byFile: Map<string, InboundTurn[]>;
  byMember: Map<string, InboundTurn[]>;
}

export function indexTurns(turns: readonly InboundTurn[]): TurnIndex {
  const byFile = new Map<string, InboundTurn[]>();
  const byMember = new Map<string, InboundTurn[]>();
  for (const turn of turns) {
    const inFile = byFile.get(turn.sessionFile) ?? [];
    inFile.push(turn);
    byFile.set(turn.sessionFile, inFile);
    if (turn.forkDuplicate) continue;
    const inMember = byMember.get(turn.member) ?? [];
    inMember.push(turn);
    byMember.set(turn.member, inMember);
  }
  for (const list of byFile.values()) list.sort(byTime);
  for (const list of byMember.values()) list.sort(byTime);
  return { byFile, byMember };
}

/** 模型当时能看到的此前回合：同一会话文件（同一代）里、入站时间早于本回合的，旧→新 */
export function contextHistory(index: TurnIndex, turn: InboundTurn): InboundTurn[] {
  return (index.byFile.get(turn.sessionFile) ?? []).filter(
    (other) => other.tsMs < turn.tsMs && other.key !== turn.key
  );
}

/** 规则判定用的历史：同成员此前回合，剔除分叉复制（与 P0 同口径） */
export function rulesHistory(index: TurnIndex, turn: InboundTurn): InboundTurn[] {
  return (index.byMember.get(turn.member) ?? []).filter(
    (other) => other.tsMs < turn.tsMs && other.key !== turn.key
  );
}

export function resolveSessionFile(appData: string, sessionFile: string): string {
  if (path.isAbsolute(sessionFile)) return sessionFile;
  if (sessionFile.includes('/')) return path.join(appData, sessionFile);
  return path.join(appData, 'agent', 'sessions', sessionFile);
}

/** 该代会话文件开头的 <secretary-brief>；没有（首代或未开分代）返回 null，读不到也返回 null */
export function readBrief(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.includes(SECRETARY_BRIEF_CUSTOM_TYPE)) continue;
    try {
      const entry = JSON.parse(line) as { customType?: unknown; content?: unknown };
      if (entry.customType !== SECRETARY_BRIEF_CUSTOM_TYPE) continue;
      const content =
        typeof entry.content === 'string' ? entry.content : messageText({ content: entry.content });
      return content || null;
    } catch {}
  }
  return null;
}

/** 金标：AUDIT/gold/labels.jsonl 的 expect（只取 speak/silent）+ samples.json 的 id → 回合 key */
export function readGoldExpectations(goldDir: string): Map<string, Binary> {
  const out = new Map<string, Binary>();
  let idToKey: Record<string, unknown> = {};
  try {
    idToKey = JSON.parse(readFileSync(path.join(goldDir, 'samples.json'), 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {}
  let lines: string[] = [];
  try {
    lines = readFileSync(path.join(goldDir, 'labels.jsonl'), 'utf8').split('\n');
  } catch {
    return out;
  }
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { id?: unknown; key?: unknown; expect?: unknown };
      if (row.expect !== 'speak' && row.expect !== 'silent') continue;
      const mapped = typeof row.id === 'string' ? idToKey[row.id] : undefined;
      const key =
        typeof mapped === 'string' ? mapped : typeof row.key === 'string' ? row.key : null;
      if (key) out.set(key, row.expect);
    } catch {}
  }
  return out;
}
