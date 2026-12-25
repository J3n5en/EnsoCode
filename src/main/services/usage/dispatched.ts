import path from 'node:path';
import { readPersistedConversations } from '../../ipc/settings';

/** 秘书派出的会话的 jsonl 文件名：正文由秘书撰写，不能算用户说过的话 */
export function secretaryDispatchedFiles(): Set<string> {
  const files = new Set<string>();
  for (const row of Object.values(readPersistedConversations())) {
    if (!row.secretaryOrigin) continue;
    const previous = Array.isArray(row.previousSessionFiles) ? row.previousSessionFiles : [];
    for (const file of [row.sessionFile, ...previous]) {
      if (typeof file === 'string' && file) files.add(path.basename(file));
    }
  }
  return files;
}
