import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { isAppLoggingEnabled } from './appLogFile';
import { redactLogText } from './redactSecrets';

/**
 * 追加一行带时间戳的日志；应用日志关闭时不写（force 例外）。超过上限时从头写，避免无界增长。写失败静默忽略。
 * force 给「开着开关才有记录就等于没有」的现场用，例如 worker 崩溃栈。
 * 落盘前统一脱敏：调用方忘做或做漏都不会把密钥写进磁盘，这是唯一的写盘点。
 */
export function appendCappedLog(
  file: string,
  text: string,
  maxBytes = 512 * 1024,
  options: { force?: boolean } = {}
): void {
  if (!options.force && !isAppLoggingEnabled()) return;
  const line = `[${new Date().toISOString()}] ${redactLogText(text)}\n`;
  try {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {}
    if (size + line.length > maxBytes) writeFileSync(file, line, 'utf8');
    else appendFileSync(file, line, 'utf8');
  } catch {}
}
