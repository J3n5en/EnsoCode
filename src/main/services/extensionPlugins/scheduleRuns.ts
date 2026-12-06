import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ID = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;
const DIR = 'schedule-runs';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 定时任务上次开始运行的时间，按插件一个文件；应用重启后据此决定补跑还是按剩余时间排。
 * 停用保留，卸载删文件。
 */
export class ScheduleRunStore {
  private readonly cache = new Map<string, Map<string, number>>();

  constructor(private readonly root: string) {}

  lastRunAt(pluginId: string, scheduleId: string): number | undefined {
    return this.load(pluginId).get(scheduleId);
  }

  /** 写盘失败只是重启后按没跑过处理，不能让这次运行失败 */
  markStarted(pluginId: string, scheduleId: string, at: number): void {
    if (!ID.test(pluginId)) return;
    const next = new Map(this.load(pluginId));
    next.set(scheduleId, at);
    this.cache.set(pluginId, next);
    try {
      mkdirSync(join(this.root, DIR), { recursive: true });
      const target = this.path(pluginId);
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, lastRunAt: Object.fromEntries(next) }), {
        mode: 0o600,
      });
      renameSync(tmp, target);
    } catch {
      // 磁盘错误：内存里照样记，本次运行期间不受影响
    }
  }

  remove(pluginId: string): void {
    this.cache.delete(pluginId);
    if (ID.test(pluginId)) rmSync(this.path(pluginId), { force: true });
  }

  private load(pluginId: string): Map<string, number> {
    const cached = this.cache.get(pluginId);
    if (cached) return cached;
    const out = new Map<string, number>();
    if (ID.test(pluginId)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(this.path(pluginId), 'utf8'));
        if (isRecord(raw) && raw.version === 1 && isRecord(raw.lastRunAt)) {
          for (const [id, at] of Object.entries(raw.lastRunAt))
            if (typeof at === 'number' && Number.isFinite(at)) out.set(id, at);
        }
      } catch {
        // 没有文件或损坏按没跑过处理
      }
    }
    this.cache.set(pluginId, out);
    return out;
  }

  private path(pluginId: string): string {
    return join(this.root, DIR, `${pluginId}.json`);
  }
}

/**
 * 排第一次触发要等多久：从没跑过或已到期立刻跑（错过几次都只补这一次），否则只等剩余时间；
 * 时钟回拨导致上次时间在未来时，最多等一个完整间隔。
 */
export function firstRunDelayMs(
  lastRunAt: number | undefined,
  intervalMs: number,
  now: number
): number {
  if (lastRunAt === undefined) return 0;
  return Math.min(intervalMs, Math.max(0, lastRunAt + intervalMs - now));
}
