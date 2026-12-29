import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AgyStoredSession {
  sessionId: string;
  /** 上一轮结束时的 Enso 对话指纹；下一轮进来若对不上说明发生了切模型穿插、回退、编辑重发或压缩 */
  historyFingerprint?: string;
}

const SAFE_AGY_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * 清理 Enso 自己创建并已废弃的 agy 会话磁盘产物（`conversations/<id>*` 与 `brain/<id>`）。
 * 严格校验 UUID/安全标识、真实目录边界与非符号链接，绝不触碰用户在终端独立创建的任何会话。
 */
export function pruneAgyConversationArtifacts(
  agySessionId: string,
  cliDir = path.join(os.homedir(), '.gemini', 'antigravity-cli')
): void {
  if (!SAFE_AGY_SESSION_ID.test(agySessionId)) return;
  let realCliDir: string;
  try {
    realCliDir = realpathSync(cliDir);
  } catch {
    return;
  }
  const removeIfOwnedEntry = (parentDir: string, entryName: string) => {
    const target = path.join(parentDir, entryName);
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink()) return;
      if (path.dirname(target) !== parentDir) return;
      rmSync(target, { recursive: true, force: true });
    } catch {
      // ignore concurrent deletion
    }
  };

  const convDir = path.join(realCliDir, 'conversations');
  try {
    if (!lstatSync(convDir).isSymbolicLink()) {
      for (const name of readdirSync(convDir)) {
        if (name === agySessionId || name.startsWith(`${agySessionId}.`)) {
          removeIfOwnedEntry(convDir, name);
        }
      }
    }
  } catch {
    // ignore missing conversations dir
  }

  const brainDir = path.join(realCliDir, 'brain');
  try {
    if (!lstatSync(brainDir).isSymbolicLink()) {
      removeIfOwnedEntry(brainDir, agySessionId);
    }
  } catch {
    // ignore missing brain dir
  }
}

/** 当旧的 Enso 创建会话被新会话替换且不再被任何 Enso 会话引用时，回收其磁盘残留。 */
export function gcReplacedAgySession(
  file: string,
  previousSessionId: string | undefined,
  nextSessionId: string,
  cliDir?: string
): void {
  if (!previousSessionId || previousSessionId === nextSessionId) return;
  const map = readMap(file);
  const stillReferenced = Object.values(map).some((entry) => entry.sessionId === previousSessionId);
  if (!stillReferenced) {
    pruneAgyConversationArtifacts(previousSessionId, cliDir);
  }
}

export function agySessionStorePath(sessionDir: string): string {
  return path.join(sessionDir, 'agy-sessions.json');
}

export function readAgySessionRecord(
  file: string,
  ensoSessionId: string
): AgyStoredSession | undefined {
  return readMap(file)[ensoSessionId];
}

export function readAgySessionId(file: string, ensoSessionId: string): string | undefined {
  return readAgySessionRecord(file, ensoSessionId)?.sessionId;
}

export function writeAgySessionRecord(
  file: string,
  ensoSessionId: string,
  record: AgyStoredSession
): void {
  const map = readMap(file);
  map[ensoSessionId] = record;
  writeMap(file, map);
}

export function writeAgySessionId(
  file: string,
  ensoSessionId: string,
  agySessionId: string,
  historyFingerprint?: string
): void {
  writeAgySessionRecord(file, ensoSessionId, {
    sessionId: agySessionId,
    ...(historyFingerprint !== undefined ? { historyFingerprint } : {}),
  });
}

export function clearAgySessionId(file: string, ensoSessionId: string): void {
  const map = readMap(file);
  if (!(ensoSessionId in map)) return;
  delete map[ensoSessionId];
  writeMap(file, map);
}

function writeMap(file: string, map: Record<string, AgyStoredSession>): void {
  // 无指纹条目仍存纯字符串以兼容旧格式，带指纹条目存 { id, historyFingerprint }
  const raw: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(map)) {
    if (!entry.sessionId) continue;
    raw[key] =
      entry.historyFingerprint !== undefined
        ? { id: entry.sessionId, historyFingerprint: entry.historyFingerprint }
        : entry.sessionId;
  }
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(raw)}\n`);
  renameSync(tmp, file);
}

function readMap(file: string): Record<string, AgyStoredSession> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, AgyStoredSession> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value) {
        map[key] = { sessionId: value };
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const row = value as { id?: unknown; sessionId?: unknown; historyFingerprint?: unknown };
        const id =
          typeof row.id === 'string'
            ? row.id
            : typeof row.sessionId === 'string'
              ? row.sessionId
              : '';
        if (!id) continue;
        map[key] = {
          sessionId: id,
          ...(typeof row.historyFingerprint === 'string'
            ? { historyFingerprint: row.historyFingerprint }
            : {}),
        };
      }
    }
    return map;
  } catch {
    return {};
  }
}
