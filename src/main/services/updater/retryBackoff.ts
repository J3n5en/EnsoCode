import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 同一个目标版本连续下载失败到这个次数就停掉自动重试，只等用户手动点「重试」 */
export const MAX_AUTO_ATTEMPTS = 3;
/**
 * 第 n 次失败后等多久再自动重试：1 分钟 → 10 分钟 → 1 小时 → 6 小时。
 * 实际延迟再被 AutoUpdater 的常规检查间隔（CHECK_INTERVAL_MS）封顶。
 */
export const RETRY_BACKOFF_MS = [60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
export const UPDATE_RETRY_FILE = 'updater-retry.json';
/** 下次重试时刻远于此的记录视为坏数据（时钟回拨或手改）：丢掉，不让它把自动更新卡住 */
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

/** 下载失败记账：按下载目标版本计数，换了版本就从头算 */
export interface UpdateRetryRecord {
  version: string;
  failures: number;
  nextAttemptAt: number;
}

export function retryDelayMs(failures: number): number {
  const index = Math.min(Math.max(failures, 1), RETRY_BACKOFF_MS.length) - 1;
  return RETRY_BACKOFF_MS[index];
}

export function readUpdateRetry(dir: string, now = Date.now()): UpdateRetryRecord | null {
  try {
    const record = JSON.parse(readFileSync(path.join(dir, UPDATE_RETRY_FILE), 'utf8')) as {
      version?: unknown;
      failures?: unknown;
      nextAttemptAt?: unknown;
    };
    const { version, failures, nextAttemptAt } = record;
    if (typeof version !== 'string' || version === '') return null;
    if (typeof failures !== 'number' || !Number.isFinite(failures) || failures < 1) return null;
    if (typeof nextAttemptAt !== 'number' || !Number.isFinite(nextAttemptAt)) return null;
    if (nextAttemptAt > now + MAX_FUTURE_MS) return null;
    return { version, failures, nextAttemptAt };
  } catch {
    return null;
  }
}

export function writeUpdateRetry(dir: string, record: UpdateRetryRecord): void {
  writeFileSync(path.join(dir, UPDATE_RETRY_FILE), JSON.stringify({ v: 1, ...record }), {
    mode: 0o600,
  });
}

export function clearUpdateRetry(dir: string): void {
  rmSync(path.join(dir, UPDATE_RETRY_FILE), { force: true });
}
