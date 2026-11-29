import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CursorSdkStoredSession {
  agentId: string;
  assistantTurns: number;
  keyFingerprint: string;
  sentMode: 'agent' | 'plan';
  sentAppend: string;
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
