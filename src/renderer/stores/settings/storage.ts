/**
 * Zustand persist 存储适配器：通过 IPC 持久化到主进程的 settings.json
 */
import type { PersistStorage, StorageValue } from 'zustand/middleware';

/**
 * 已完成首次水合（persist 已 merge 磁盘状态）的 store 名。
 * zustand persist 对每次 setState 都会 setItem（不看是否已水合），窗口刚起时任何早于
 * merge 的 setState（如 Main 的 source-authority 广播）都会把「默认值 + 一个字段」整份写回，
 * 覆盖磁盘配置并广播给其他窗口 → 设置全丢。
 * 闸门不能在 getItem 返回时开：从 read 回包到 persist merge 之间还有几个 microtask，
 * 内存仍是 initialState。各 store 在 onRehydrateStorage 回调首行调 openPersistWriteGate，
 * 这正是 merge 之后、回调自身补写之前的那一点。开闸前的写入直接丢弃，不排队。
 */
const SETTINGS_KEY = 'enso-settings';
const SETTINGS_REV_FIELD = '__ensoSettingsRev';
const hydratedNames = new Set<string>();
/** 最近一次从 Main 读回但尚未完成 persist merge 的 enso-settings 版本号 */
let pendingSettingsRev: number | undefined;
/** 已 merge 进内存的 enso-settings 版本号；写回时作为 baseRev 交给宿主做三路合并/过期校验 */
let committedSettingsRev: number | undefined;
/** 并发 persist 时只认最新一次 getItem 的版本号，较早发起但更晚返回的读不能覆盖它 */
let settingsReadSeq = 0;
const inflight = new Set<Promise<void>>();
/** 节流中的写入：立即发出积压值（进托盘、更新、卸载页面前） */
const flushers = new Set<() => void>();
let unloadFlushInstalled = false;

/** 本渲染进程接受的落盘更新次数（含合并中的更新），用于检测跨窗口重读期间的本地变更。 */
let writeGeneration = 0;
export const getWriteGeneration = (): number => writeGeneration;

function trackWrite(done: Promise<void>): Promise<void> {
  inflight.add(done);
  void done.finally(() => inflight.delete(done));
  return done;
}

/** 立即发出节流中的写入并等所有在途 persist 写完，供进托盘、更新、退出前落盘。 */
export async function flushElectronPersist(): Promise<void> {
  for (const flush of flushers) flush();
  await Promise.all([...inflight]);
}

/** 刷新 / 关窗卸载页面时把节流中的积压写出去：IPC 在 pagehide 里同步发出，Main 照常收到 */
function installUnloadFlush(): void {
  if (unloadFlushInstalled || typeof window.addEventListener !== 'function') return;
  unloadFlushInstalled = true;
  window.addEventListener('pagehide', () => void flushElectronPersist());
}

/** persist 已把磁盘状态 merge 进内存，之后的落盘可放行。读失败（error 有值）不得调用。 */
export function openPersistWriteGate(name: string): void {
  hydratedNames.add(name);
  if (name === SETTINGS_KEY) {
    committedSettingsRev = pendingSettingsRev;
  }
}

export const electronStorage = {
  getItem: async (name: string): Promise<string | null> => {
    const readSeq = name === SETTINGS_KEY ? ++settingsReadSeq : 0;
    const data = await window.electronAPI.settings.read();
    if (name === SETTINGS_KEY && readSeq === settingsReadSeq) {
      const rev =
        data && typeof data === 'object'
          ? (data as Record<string, unknown>)[SETTINGS_REV_FIELD]
          : undefined;
      pendingSettingsRev = typeof rev === 'number' ? rev : undefined;
    }
    if (data && typeof data === 'object' && name in data) {
      return JSON.stringify((data as Record<string, unknown>)[name]);
    }
    return null;
  },

  // 按键写：主进程合并到最新全量,避免与其他 store/窗口的写互相覆盖
  setItem: async (name: string, value: string): Promise<void> => {
    if (!hydratedNames.has(name)) return;
    writeGeneration++;
    const parsed = JSON.parse(value);
    await trackWrite(
      (name === SETTINGS_KEY && committedSettingsRev !== undefined
        ? window.electronAPI.settings.writeKey(name, parsed, committedSettingsRev)
        : window.electronAPI.settings.writeKey(name, parsed)
      ).then(() => undefined)
    );
  },

  removeItem: async (name: string): Promise<void> => {
    if (!hydratedNames.has(name)) return;
    writeGeneration++;
    await trackWrite(
      (name === SETTINGS_KEY && committedSettingsRev !== undefined
        ? window.electronAPI.settings.writeKey(name, undefined, committedSettingsRev)
        : window.electronAPI.settings.writeKey(name, undefined)
      ).then(() => undefined)
    );
  },
};

export interface PersistStorageOptions<State> {
  /** 整份读取；默认读 settings.read() 里的同名键 */
  read?: (name: string) => Promise<StorageValue<State> | null>;
  /** 写回时附带的确认号；缺省不传，其他 store 的 IPC 形状不变 */
  ackSeq?: () => number;
  /**
   * 距上一次发出至少隔多久再发这份 state；previous 是上一次发出的 state。
   * 缺省不节流（只合并在途期间的更新）。删除、flushElectronPersist、读取都不等。
   */
  minIntervalMs?: (previous: State | undefined, next: State) => number;
}

/**
 * 流式会话使用对象级入口，在序列化和跨进程复制之前合并更新。
 * 同键只保留一个在途写入与一个最新待写值；整个批次共享完成 Promise。
 * 给了 minIntervalMs 时，待写值在节流窗口内继续合并，到期才发出。
 */
export function createElectronPersistStorage<State>(
  options: PersistStorageOptions<State> = {}
): PersistStorage<State> {
  type Write = { value: StorageValue<State> | undefined; ackSeq: number | undefined };
  type Queue = { pending?: Write; done: Promise<void>; flush: boolean; wake?: () => void };
  const queues = new Map<string, Queue>();
  const lastWrite = new Map<string, { state: State | undefined; ackSeq: number | undefined }>();
  const lastSent = new Map<string, { at: number; state: State | undefined }>();

  function dueAt(name: string, queue: Queue, write: Write): number {
    const sent = lastSent.get(name);
    if (queue.flush || !options.minIntervalMs || !sent || !write.value) return 0;
    return sent.at + options.minIntervalMs(sent.state, write.value.state);
  }

  function flushQueue(queue: Queue): void {
    queue.flush = true;
    queue.wake?.();
  }

  function enqueue(name: string, value: StorageValue<State> | undefined): Promise<void> | void {
    if (!hydratedNames.has(name)) return;
    // 确认号与值同一时刻捕获：persist 在 setState 的同步回调里入队，
    // 应用补丁时已先推进确认号，两者必须来自同一份状态
    const ackSeq = options.ackSeq?.();
    const stateRef = value?.state;
    const last = lastWrite.get(name);
    if (last && last.state === stateRef && last.ackSeq === ackSeq) return;
    lastWrite.set(name, { state: stateRef, ackSeq });
    writeGeneration++;
    const existing = queues.get(name);
    if (existing) {
      existing.pending = { value, ackSeq };
      // 睡着的节流按最新值重算到期时刻（有实质变化会提前）
      existing.wake?.();
      return existing.done;
    }

    let finish!: () => void;
    let fail!: (error: unknown) => void;
    const queue: Queue = {
      pending: { value, ackSeq },
      flush: false,
      done: new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
    };
    queues.set(name, queue);
    const flush = () => flushQueue(queue);
    flushers.add(flush);
    if (options.minIntervalMs) installUnloadFlush();
    // persist 通常不等待写入；报告失败并标记已处理，同时保留调用方可等待的拒绝结果。
    void queue.done.catch((error: unknown) => console.error('会话持久化失败', name, error));
    void trackWrite(queue.done.catch(() => undefined));
    async function drain(): Promise<void> {
      let failure: { error: unknown } | undefined;
      while (queue.pending) {
        const wait = dueAt(name, queue, queue.pending) - Date.now();
        if (wait > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, wait);
            queue.wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          queue.wake = undefined;
          continue;
        }
        const next = queue.pending;
        queue.pending = undefined;
        lastSent.set(name, { at: Date.now(), state: next.value?.state });
        try {
          const written =
            next.ackSeq === undefined
              ? await window.electronAPI.settings.writeKey(name, next.value)
              : await window.electronAPI.settings.writeKey(name, next.value, next.ackSeq);
          if (!written) throw new Error(`写入 ${name} 失败`);
        } catch (error) {
          const current = lastWrite.get(name);
          if (current && current.state === next.value?.state && current.ackSeq === next.ackSeq) {
            lastWrite.delete(name);
          }
          failure ??= { error };
        }
      }
      queues.delete(name);
      flushers.delete(flush);
      if (failure) fail(failure.error);
      else finish();
    }
    void drain();
    return queue.done;
  }

  return {
    async getItem(name) {
      const queue = queues.get(name);
      if (queue) {
        flushQueue(queue);
        await queue.done;
      }
      if (options.read) return options.read(name);
      const data = await window.electronAPI.settings.read();
      return data && typeof data === 'object' && name in data
        ? (data as Record<string, StorageValue<State>>)[name]
        : null;
    },
    setItem: enqueue,
    removeItem: (name) => enqueue(name, undefined),
  };
}
