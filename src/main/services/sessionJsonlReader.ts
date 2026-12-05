import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

const CURRENT_SESSION_VERSION = 3;
const READ_BUFFER_SIZE = 1024 * 1024;

interface SessionHeaderLike {
  type: 'session';
  id: string;
  version?: number;
}

type RawEntry = Record<string, unknown>;

function parseEntryLine(line: string): RawEntry | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as RawEntry)
      : null;
  } catch {
    return null;
  }
}

function isValidHeader(entry: RawEntry | undefined): entry is RawEntry & SessionHeaderLike {
  return Boolean(entry && entry.type === 'session' && typeof entry.id === 'string');
}

function migrateV1ToV2(entries: RawEntry[]): void {
  let prevId: string | null = null;
  let seq = 0;
  for (const entry of entries) {
    if (entry.type === 'session') {
      entry.version = 2;
      continue;
    }
    const id = `v1-${(++seq).toString(16).padStart(6, '0')}`;
    entry.id = id;
    entry.parentId = prevId;
    prevId = id;
    if (entry.type === 'compaction' && typeof entry.firstKeptEntryIndex === 'number') {
      const target = entries[entry.firstKeptEntryIndex];
      if (target && target.type !== 'session' && typeof target.id === 'string') {
        entry.firstKeptEntryId = target.id;
      }
      delete entry.firstKeptEntryIndex;
    }
  }
}

function migrateV2ToV3(entries: RawEntry[]): void {
  for (const entry of entries) {
    if (entry.type === 'session') {
      entry.version = 3;
      continue;
    }
    if (entry.type === 'message') {
      const message = entry.message;
      if (
        message &&
        typeof message === 'object' &&
        (message as Record<string, unknown>).role === 'hookMessage'
      ) {
        (message as Record<string, unknown>).role = 'custom';
      }
    }
  }
}

function migrateInMemory(entries: RawEntry[]): void {
  const header = entries.find((entry) => entry.type === 'session');
  const version = typeof header?.version === 'number' ? header.version : 1;
  if (version >= CURRENT_SESSION_VERSION) return;
  if (version < 2) migrateV1ToV2(entries);
  if (version < 3) migrateV2ToV3(entries);
}

function extractBranch(entries: RawEntry[], fromId?: string): SessionEntry[] {
  if (entries.length === 0) return [];
  migrateInMemory(entries);

  const byId = new Map<string, SessionEntry>();
  let leafId: string | null = null;

  for (const raw of entries) {
    if (raw.type === 'session') continue;
    const entry = raw as unknown as SessionEntry;
    if (typeof entry.id === 'string') {
      byId.set(entry.id, entry);
      leafId = entry.id;
    }
  }

  const startId = fromId ?? leafId;
  if (!startId) return [];

  const branch: SessionEntry[] = [];
  const visited = new Set<string>();
  let current = byId.get(startId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    branch.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  branch.reverse();
  return branch;
}

/**
 * 纯 JS 只读解析 pi session JSONL，等价于 `SessionManager.open(file).getBranch(fromId)`，
 * 但不引入 `@earendil-works/pi-coding-agent` 且永不改写磁盘文件。
 */
export function readSessionBranch(filePath: string, fromId?: string): SessionEntry[] {
  if (!existsSync(filePath)) return [];

  const entries: RawEntry[] = [];
  let pending = '';
  const fd = openSync(filePath, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(READ_BUFFER_SIZE);
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let lineStart = 0;
      let newlineIndex = pending.indexOf('\n', lineStart);
      while (newlineIndex !== -1) {
        const entry = parseEntryLine(pending.slice(lineStart, newlineIndex));
        if (entry) entries.push(entry);
        lineStart = newlineIndex + 1;
        newlineIndex = pending.indexOf('\n', lineStart);
      }
      pending = pending.slice(lineStart);
    }
    pending += decoder.end();
    const finalEntry = parseEntryLine(pending);
    if (finalEntry) entries.push(finalEntry);
  } finally {
    closeSync(fd);
  }

  if (entries.length === 0) {
    if (statSync(filePath).size > 0) {
      throw new Error(`Session file is not a valid session: ${filePath}`);
    }
    return [];
  }

  if (!isValidHeader(entries[0])) {
    throw new Error(`Session file is not a valid session: ${filePath}`);
  }

  return extractBranch(entries, fromId);
}
