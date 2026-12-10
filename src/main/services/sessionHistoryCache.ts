import { getMemoryGovernor, type MemoryGovernor } from '@shared/memoryGovernor';

/**
 * 按文件签名（mtime+size）记住整文件解析结果。会话 jsonl 动辄几十 MB，
 * 远端每次取尾窗、上翻一页都整文件同步解析会卡住主进程；文件没变就复用。
 * 按条数和文件字节预算 LRU 淘汰，空闲一段时间整体释放，并接入 MemoryGovernor 响应降压回收。
 */
export interface FileMemoOptions {
  stat(file: string): { mtimeMs: number; size: number } | null;
  maxEntries?: number;
  maxBytes?: number;
  idleMs?: number;
  /** 接入的 MemoryGovernor，默认接入主进程共享实例；传 null 显式禁用注册 */
  governor?: Pick<MemoryGovernor, 'register'> | null;
  /** 在 governor 中注册的缓存名称 */
  name?: string;
  /** 时间源（毫秒），默认 Date.now */
  now?: () => number;
}

export function createFileMemo<T>(options: FileMemoOptions) {
  const maxEntries = options.maxEntries ?? 2;
  const maxBytes = options.maxBytes ?? 24 * 1024 * 1024;
  const idleMs = options.idleMs ?? 60_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { sig: string; size: number; value: T; lastAccessAt: number }>();
  let bytes = 0;
  let idle: ReturnType<typeof setTimeout> | null = null;

  const remove = (id: string): void => {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    bytes -= entry.size;
  };
  const clear = (): void => {
    entries.clear();
    bytes = 0;
    if (idle) clearTimeout(idle);
    idle = null;
  };
  const touch = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(clear, idleMs);
    idle.unref?.();
  };

  const evictIdleEntries = (): number => {
    const cutoff = now() - idleMs;
    let evicted = 0;
    for (const [id, entry] of [...entries.entries()]) {
      if (entry.lastAccessAt <= cutoff) {
        remove(id);
        evicted += 1;
      }
    }
    if (entries.size === 0 && idle) {
      clearTimeout(idle);
      idle = null;
    }
    return evicted;
  };

  const governor = options.governor === undefined ? getMemoryGovernor() : options.governor;
  const unregister = governor
    ? governor.register(options.name ?? 'main:session-history-cache', {
        onIdle: evictIdleEntries,
        onPressure: () => {
          const count = entries.size;
          if (count > 0) clear();
          return count;
        },
      })
    : () => undefined;

  return {
    get(file: string, key: string, load: (file: string) => T): T {
      const id = `${key}\0${file}`;
      const stat = options.stat(file);
      const sig = stat ? `${stat.mtimeMs}:${stat.size}` : '';
      const hit = entries.get(id);
      if (stat && hit?.sig === sig) {
        entries.delete(id);
        hit.lastAccessAt = now();
        entries.set(id, hit);
        touch();
        return hit.value;
      }
      remove(id);
      const value = load(file);
      if (!stat || stat.size > maxBytes) return value;
      entries.set(id, { sig, size: stat.size, value, lastAccessAt: now() });
      bytes += stat.size;
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries && bytes <= maxBytes) break;
        remove(oldest);
      }
      touch();
      return value;
    },
    clear,
    dispose(): void {
      clear();
      unregister();
    },
    stats(): { entries: number; bytes: number } {
      return { entries: entries.size, bytes };
    },
  };
}
