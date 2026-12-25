import { redactSecrets } from '@shared/redactSecrets';
import type { PluginLogLevel } from './process';

export type PluginLogSource = 'console' | 'stdout' | 'stderr' | 'lifecycle';

export interface PluginLogEntry {
  at: number;
  level: PluginLogLevel;
  source: PluginLogSource;
  text: string;
}

export const TAIL_MAX_ENTRIES = 500;
export const TAIL_MAX_CHARS = 2000;
const TRUNCATED = '…（已截断）';

/** 日志行正文：console 不加前缀，其余标出来源；磁盘日志与内存末尾共用 */
export const sourcedMessage = (source: PluginLogSource, text: string): string =>
  source === 'console' ? text : `[${source}] ${text}`;

/** 每个插件最近的日志，只在内存里；日志开关关闭时也记，重启后丢失 */
export class PluginLogTail {
  private readonly entries = new Map<string, PluginLogEntry[]>();

  /** 其余日志在读取时才打码；要截断的先打码，否则切掉收尾引号的半截密钥就认不出来了 */
  push(id: string, entry: PluginLogEntry): void {
    const full = entry.text.length > TAIL_MAX_CHARS ? redactSecrets(entry.text) : entry.text;
    const text =
      full.length > TAIL_MAX_CHARS ? `${full.slice(0, TAIL_MAX_CHARS)}${TRUNCATED}` : full;
    let list = this.entries.get(id);
    if (!list) {
      list = [];
      this.entries.set(id, list);
    }
    list.push({ ...entry, text });
    if (list.length > TAIL_MAX_ENTRIES) list.splice(0, list.length - TAIL_MAX_ENTRIES);
  }

  /** 与磁盘日志同格式：`ISO [level] message`，每条一行；没有记录返回空串 */
  text(id: string): string {
    return (this.entries.get(id) ?? [])
      .map(
        (entry) =>
          `${new Date(entry.at).toISOString()} [${entry.level}] ${sourcedMessage(entry.source, entry.text)}\n`
      )
      .join('');
  }

  discard(id: string): void {
    this.entries.delete(id);
  }
}
