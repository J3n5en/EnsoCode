import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 会话 → SDK agent 的映射文件，放在 sessions 目录下，按 EnsoCode 会话 id 建键 */
export const CURSOR_SDK_SESSION_MAP_FILE = 'cursor-sdk-sessions.json';
/** SDK 本地对话存储根目录（agent 数据目录下），每个 EnsoCode 会话一层子目录 */
export const CURSOR_SDK_STORE_DIR = 'cursor-sdk-store';

export function cursorSdkSessionMapPath(sessionDir: string): string {
  return path.join(sessionDir, CURSOR_SDK_SESSION_MAP_FILE);
}

/** 会话 id 编码成单层目录名；`.`/`..` 这类编码后不变的分量也转义，不会越出 store 根 */
function sessionSegment(ensoSessionId: string): string {
  return encodeURIComponent(ensoSessionId).replace(/^\.+$/, (dots) => '%2E'.repeat(dots.length));
}

export function cursorSdkSessionStoreDir(agentDataDir: string, ensoSessionId: string): string {
  return path.join(agentDataDir, CURSOR_SDK_STORE_DIR, sessionSegment(ensoSessionId) || '%00');
}

/** 这个会话自己或它的子会话（`<id>::cw-*`、`<id>-*`）的 id */
function ownedBy(conversationId: string, sessionId: string): boolean {
  return (
    sessionId === conversationId ||
    sessionId.startsWith(`${conversationId}::`) ||
    sessionId.startsWith(`${conversationId}-`)
  );
}

/**
 * 删除会话时清掉 SDK 本地副本：store 下该会话及子会话的目录，和映射文件里对应条目。
 * best-effort：目录不存在、映射损坏都不抛错，损坏的映射原样保留。
 */
export function forgetCursorSdkSession(
  sessionDir: string,
  agentDataDir: string,
  conversationId: string
): void {
  if (!conversationId) return;
  const storeRoot = path.join(agentDataDir, CURSOR_SDK_STORE_DIR);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(storeRoot);
  } catch {}
  for (const entry of entries) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(entry);
    } catch {
      continue;
    }
    if (!ownedBy(conversationId, sessionId)) continue;
    try {
      fs.rmSync(path.join(storeRoot, entry), { recursive: true, force: true });
    } catch {}
  }

  const mapFile = cursorSdkSessionMapPath(sessionDir);
  let map: Record<string, unknown>;
  try {
    const parsed = JSON.parse(fs.readFileSync(mapFile, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    map = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const kept = Object.fromEntries(
    Object.entries(map).filter(([sessionId]) => !ownedBy(conversationId, sessionId))
  );
  if (Object.keys(kept).length === Object.keys(map).length) return;
  try {
    const tmp = `${mapFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(kept), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, mapFile);
  } catch {}
}

export interface CursorSdkStoredSession {
  agentId: string;
  assistantTurns: number;
  keyFingerprint: string;
  sentMode: 'agent' | 'plan';
  sentAppend: string;
  /** Cursor SDK 内部自动压缩后置位，提醒下一轮 resume 时重发 `<enso_instructions>`。 */
  needsInstructionsReinject?: boolean;
}

export function fingerprintCursorApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16);
}

function readAll(file: string): Record<string, CursorSdkStoredSession> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, CursorSdkStoredSession>)
      : {};
  } catch {
    return {};
  }
}

export function readCursorSdkSession(
  file: string,
  ensoSessionId: string
): CursorSdkStoredSession | undefined {
  const entry = readAll(file)[ensoSessionId];
  if (
    !entry ||
    typeof entry.agentId !== 'string' ||
    !entry.agentId ||
    typeof entry.assistantTurns !== 'number' ||
    typeof entry.keyFingerprint !== 'string'
  ) {
    return undefined;
  }
  return entry;
}

export function writeCursorSdkSession(
  file: string,
  ensoSessionId: string,
  value: CursorSdkStoredSession
): void {
  const map = readAll(file);
  map[ensoSessionId] = value;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // 映射写失败只影响下次会话恢复，不阻断当前轮回复
  }
}
