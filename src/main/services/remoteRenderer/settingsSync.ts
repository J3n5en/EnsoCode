import { isDeepStrictEqual } from 'node:util';
import { restoreSecrets } from './secrets';

export const SETTINGS_KEY = 'enso-settings';
export const SETTINGS_REV_FIELD = '__ensoSettingsRev';

const MAX_REV_SNAPSHOTS = 64;
const MAX_SENDER_BASES = 8;

type JsonRecord = Record<string, unknown>;

export interface SettingsSenderLike {
  id: number;
  once?: (event: 'destroyed', listener: () => void) => unknown;
  send?: (channel: string, ...args: unknown[]) => void;
}

export interface MergeSettingsWriteOptions {
  remote: boolean;
}

export interface SettingsWritePlan {
  /** 合并/回填密钥后的目标 enso-settings 值 */
  value: unknown;
  /** 被拒收（旧周期/乐观水合未校对/远端冷写）：不落盘，通知写回方重读 */
  rejected: boolean;
  /** 写回基于旧版本并触发了并发三路合并：落盘后需广播 all-renderers 让写回方对齐 */
  mergedConcurrent: boolean;
  /** 实际写盘被接受后提交账本与版本号；diverged 表示宿主侧又做了二次修正（如补回后台模型） */
  commit: (finalValue: unknown, options?: { diverged?: boolean }) => void;
}

interface BaseEntry {
  /** 该 sender 当前内存应持有的 enso-settings 快照（未脱敏） */
  base: unknown;
  /** 该 base 对应的最新宿主版本号；发生并发合并后保持旧值，直到 sender 重新读取 */
  effectiveRev: number;
}

interface SenderLedger {
  /** 按 SETTINGS_READ 下发的 readRev 记录基线，允许重读在途时收到基于上一个 readRev 的写回 */
  byReadRev: Map<number, BaseEntry>;
  latestReadRev?: number;
}

function isPlainRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function itemId(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  return typeof value.id === 'string' && value.id.length > 0 ? value.id : undefined;
}

function isIdKeyedArray(value: unknown): value is JsonRecord[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const item of value) {
    const id = itemId(item);
    if (!id || ids.has(id)) return false;
    ids.add(id);
  }
  return true;
}

function sharedOrderChanged(baseIds: readonly string[], incomingIds: readonly string[]): boolean {
  const incomingSet = new Set(incomingIds);
  const baseSet = new Set(baseIds);
  const baseCommon = baseIds.filter((id) => incomingSet.has(id));
  const incomingCommon = incomingIds.filter((id) => baseSet.has(id));
  if (baseCommon.length !== incomingCommon.length) return true;
  for (let i = 0; i < baseCommon.length; i++) {
    if (baseCommon[i] !== incomingCommon[i]) return true;
  }
  return false;
}

function mergePlainObject(
  base: JsonRecord,
  current: JsonRecord,
  rawIncoming: JsonRecord,
  comparableIncoming: JsonRecord
): JsonRecord {
  const out: JsonRecord = cloneValue(current);
  const keys = new Set([...Object.keys(base), ...Object.keys(comparableIncoming)]);
  for (const key of keys) {
    const inBase = Object.hasOwn(base, key);
    const inIncoming = Object.hasOwn(comparableIncoming, key);
    if (inBase && inIncoming && isDeepStrictEqual(base[key], comparableIncoming[key])) {
      continue;
    }
    if (!inIncoming) {
      if (inBase && Object.hasOwn(current, key) && isDeepStrictEqual(base[key], current[key])) {
        delete out[key];
      }
      continue;
    }
    // 宿主期间删掉了该字段（base 有、current 无）：桌面删除优先，避免把手机基于旧基线
    // 的并发修改连同一个被脱敏密钥（current 已无值可回填 → 空串）一起复活
    if (inBase && !Object.hasOwn(current, key)) continue;
    out[key] = mergeFieldValue(
      inBase ? base[key] : undefined,
      Object.hasOwn(current, key) ? current[key] : undefined,
      rawIncoming[key],
      comparableIncoming[key]
    );
  }
  return out;
}

function mergeIdKeyedArray(
  baseArr: readonly JsonRecord[],
  currentArr: readonly JsonRecord[],
  rawArr: readonly JsonRecord[],
  comparableArr: readonly JsonRecord[]
): JsonRecord[] {
  const baseById = new Map(baseArr.map((item) => [itemId(item)!, item]));
  const currentById = new Map(currentArr.map((item) => [itemId(item)!, item]));
  const rawById = new Map(rawArr.map((item) => [itemId(item)!, item]));
  const comparableById = new Map(comparableArr.map((item) => [itemId(item)!, item]));

  const resolvedById = new Map<string, JsonRecord>();

  // 1. 宿主当前已有的条目：保留宿主新增；对 sender 未改动的保留宿主版；对 sender 改动的做字段级三路合并
  for (const [id, currentItem] of currentById) {
    const baseItem = baseById.get(id);
    if (!baseItem) {
      resolvedById.set(id, cloneValue(currentItem));
      continue;
    }
    const comparableItem = comparableById.get(id);
    if (!comparableItem) {
      // sender 明确删掉了该条目：仅当宿主期间未修改它时执行删除，避免误删并发修改的条目
      if (!isDeepStrictEqual(baseItem, currentItem)) {
        resolvedById.set(id, cloneValue(currentItem));
      }
      continue;
    }
    if (isDeepStrictEqual(baseItem, comparableItem)) {
      resolvedById.set(id, cloneValue(currentItem));
      continue;
    }
    const rawItem = rawById.get(id) ?? comparableItem;
    resolvedById.set(id, mergePlainObject(baseItem, currentItem, rawItem, comparableItem));
  }

  // 2. sender 并发新增的条目（不在 base 中）：补进结果
  const senderAddedIds: string[] = [];
  for (const rawItem of rawArr) {
    const id = itemId(rawItem)!;
    if (baseById.has(id) || resolvedById.has(id)) continue;
    resolvedById.set(id, cloneValue(restoreSecrets(rawItem, currentById.get(id))));
    senderAddedIds.push(id);
  }

  const baseIds = baseArr.map((item) => itemId(item)!);
  const incomingIds = rawArr.map((item) => itemId(item)!);
  const reordered = sharedOrderChanged(baseIds, incomingIds);

  const ordered: JsonRecord[] = [];
  const emitted = new Set<string>();
  const push = (id: string) => {
    if (emitted.has(id)) return;
    const item = resolvedById.get(id);
    if (!item) return;
    emitted.add(id);
    ordered.push(item);
  };

  if (reordered) {
    for (const id of incomingIds) push(id);
    for (const item of currentArr) push(itemId(item)!);
  } else {
    for (const item of currentArr) push(itemId(item)!);
    for (const id of senderAddedIds) push(id);
  }
  return ordered;
}

function mergeFieldValue(
  baseVal: unknown,
  currentVal: unknown,
  rawIncomingVal: unknown,
  comparableIncomingVal: unknown
): unknown {
  if (
    isIdKeyedArray(baseVal) &&
    isIdKeyedArray(currentVal) &&
    isIdKeyedArray(rawIncomingVal) &&
    isIdKeyedArray(comparableIncomingVal) &&
    (baseVal.length > 0 || currentVal.length > 0 || rawIncomingVal.length > 0)
  ) {
    return mergeIdKeyedArray(baseVal, currentVal, rawIncomingVal, comparableIncomingVal);
  }
  if (
    isPlainRecord(baseVal) &&
    isPlainRecord(currentVal) &&
    isPlainRecord(rawIncomingVal) &&
    isPlainRecord(comparableIncomingVal)
  ) {
    return mergePlainObject(baseVal, currentVal, rawIncomingVal, comparableIncomingVal);
  }
  return cloneValue(restoreSecrets(rawIncomingVal, currentVal));
}

function isSettingsStore(value: unknown): value is { state: JsonRecord; version?: number } {
  return isPlainRecord(value) && isPlainRecord(value.state);
}

/**
 * 对 zustand persist 的 enso-settings 容器做三路合并：
 * 仅将 sender 相对自己 base 实际改动的 state 字段合入宿主 current，未改动字段以 current 为准。
 */
export function threeWayMergeSettingsStore(
  base: unknown,
  current: unknown,
  rawIncoming: unknown,
  comparableIncoming: unknown
): unknown {
  if (!isSettingsStore(current)) {
    return cloneValue(restoreSecrets(rawIncoming, current));
  }
  if (
    !isSettingsStore(base) ||
    !isSettingsStore(rawIncoming) ||
    !isSettingsStore(comparableIncoming)
  ) {
    return cloneValue(current);
  }
  const mergedState = mergePlainObject(
    base.state,
    current.state,
    rawIncoming.state,
    comparableIncoming.state
  );
  const currentVersion = typeof current.version === 'number' ? current.version : undefined;
  const incomingVersion = typeof rawIncoming.version === 'number' ? rawIncoming.version : undefined;
  const version =
    currentVersion !== undefined && incomingVersion !== undefined
      ? Math.max(currentVersion, incomingVersion)
      : (currentVersion ?? incomingVersion);
  return {
    ...cloneValue(current),
    state: mergedState,
    ...(version === undefined ? {} : { version }),
  };
}

export function createSettingsSync(bootEpoch = Date.now() * 1000) {
  const bootRev = bootEpoch;
  let currentRev = bootRev;
  let hasSnapshot = false;
  let latestSnapshot: unknown;
  const revSnapshots = new Map<number, unknown>();
  const ledgers = new Map<number, SenderLedger>();
  const watched = new WeakSet<object>();

  function track(sender: SettingsSenderLike): void {
    if (watched.has(sender) || typeof sender.once !== 'function') return;
    watched.add(sender);
    sender.once('destroyed', () => ledgers.delete(sender.id));
  }

  function recordSnapshot(value: unknown): number {
    const cloned = cloneValue(value);
    if (!hasSnapshot || !isDeepStrictEqual(cloned, latestSnapshot)) {
      currentRev += 1;
      hasSnapshot = true;
      latestSnapshot = cloned;
      revSnapshots.set(currentRev, cloned);
      while (revSnapshots.size > MAX_REV_SNAPSHOTS) {
        const oldest = revSnapshots.keys().next().value;
        if (oldest === undefined) break;
        revSnapshots.delete(oldest);
      }
    }
    return currentRev;
  }

  function upsertSenderBase(senderId: number, readRev: number, entry: BaseEntry): void {
    let ledger = ledgers.get(senderId);
    if (!ledger) {
      ledger = { byReadRev: new Map() };
      ledgers.set(senderId, ledger);
    }
    ledger.byReadRev.delete(readRev);
    ledger.byReadRev.set(readRev, entry);
    while (ledger.byReadRev.size > MAX_SENDER_BASES) {
      const oldest = ledger.byReadRev.keys().next().value;
      if (oldest === undefined) break;
      ledger.byReadRev.delete(oldest);
    }
    if (ledger.latestReadRev === undefined || readRev >= ledger.latestReadRev) {
      ledger.latestReadRev = readRev;
    }
  }

  function pruneSenderBasesBefore(senderId: number, keepRev: number): void {
    const ledger = ledgers.get(senderId);
    if (!ledger) return;
    for (const rev of [...ledger.byReadRev.keys()]) {
      if (rev < keepRev) ledger.byReadRev.delete(rev);
    }
  }

  function syncCurrentSettings(current: unknown): number {
    return recordSnapshot(current);
  }

  function noteSettingsRead(sender: SettingsSenderLike, current: unknown): number {
    const rev = recordSnapshot(current);
    track(sender);
    upsertSenderBase(sender.id, rev, { base: cloneValue(latestSnapshot), effectiveRev: rev });
    return rev;
  }

  function currentSettingsRev(): number {
    return currentRev;
  }

  function reject(current: unknown): SettingsWritePlan {
    return {
      value: current,
      rejected: true,
      mergedConcurrent: false,
      commit: () => {},
    };
  }

  function mergeSettingsWrite(
    sender: SettingsSenderLike,
    current: unknown,
    rawValue: unknown,
    baseRev: number | undefined,
    options: MergeSettingsWriteOptions
  ): SettingsWritePlan {
    const nowRev = recordSnapshot(current);
    track(sender);

    if (rawValue === undefined) {
      if (
        baseRev !== undefined &&
        (!Number.isInteger(baseRev) || baseRev < bootRev || baseRev > nowRev)
      ) {
        return reject(current);
      }
      if (
        options.remote &&
        baseRev === undefined &&
        !ledgers.has(sender.id) &&
        current !== undefined
      ) {
        return reject(current);
      }
      return {
        value: undefined,
        rejected: false,
        mergedConcurrent: false,
        commit: (finalValue) => {
          const nextRev = recordSnapshot(finalValue);
          if (baseRev !== undefined) {
            upsertSenderBase(sender.id, baseRev, { base: undefined, effectiveRev: nextRev });
          } else {
            const ledger = ledgers.get(sender.id);
            if (ledger?.latestReadRev !== undefined) {
              upsertSenderBase(sender.id, ledger.latestReadRev, {
                base: undefined,
                effectiveRev: nextRev,
              });
            }
          }
        },
      };
    }

    let usedReadRev: number | undefined;
    let entry: BaseEntry | undefined;

    if (baseRev !== undefined) {
      if (!Number.isInteger(baseRev) || baseRev < bootRev || baseRev > nowRev) {
        return reject(current);
      }
      usedReadRev = baseRev;
      const ledger = ledgers.get(sender.id);
      entry = ledger?.byReadRev.get(baseRev);
      if (!entry) {
        if (!revSnapshots.has(baseRev)) return reject(current);
        entry = { base: revSnapshots.get(baseRev), effectiveRev: baseRev };
      }
    } else if (options.remote) {
      const ledger = ledgers.get(sender.id);
      if (ledger?.latestReadRev !== undefined) {
        usedReadRev = ledger.latestReadRev;
        entry = ledger.byReadRev.get(usedReadRev);
      }
      if (!entry) {
        if (current !== undefined) return reject(current);
        const resolved = restoreSecrets(rawValue, current);
        return {
          value: resolved,
          rejected: false,
          mergedConcurrent: false,
          commit: (finalValue) => {
            const nextRev = recordSnapshot(finalValue);
            upsertSenderBase(sender.id, nextRev, {
              base: cloneValue(finalValue),
              effectiveRev: nextRev,
            });
          },
        };
      }
    } else {
      // 未携带 baseRev 的本地调用（如旧单测直接写）：保持原覆盖语义，但仍推进全局快照版本
      const resolved = restoreSecrets(rawValue, current);
      return {
        value: resolved,
        rejected: false,
        mergedConcurrent: false,
        commit: (finalValue) => {
          recordSnapshot(finalValue);
        },
      };
    }

    // 快速路径：宿主自该 sender 上次读/写后未变化，无并发冲突
    if (entry.effectiveRev === nowRev) {
      const resolved = restoreSecrets(rawValue, current);
      const revKey = usedReadRev!;
      return {
        value: resolved,
        rejected: false,
        mergedConcurrent: false,
        commit: (finalValue, commitOptions) => {
          const nextRev = recordSnapshot(finalValue);
          if (commitOptions?.diverged) {
            upsertSenderBase(sender.id, revKey, {
              base: cloneValue(resolved),
              effectiveRev: entry.effectiveRev,
            });
          } else {
            upsertSenderBase(sender.id, revKey, {
              base: cloneValue(finalValue),
              effectiveRev: nextRev,
            });
            pruneSenderBasesBefore(sender.id, revKey);
          }
        },
      };
    }

    // 并发路径：宿主期间已被其他窗口/桌面更新，先按 sender 基线还原密钥求真差量，再三路合入最新宿主态
    const comparableIncoming = restoreSecrets(rawValue, entry.base);
    if (entry.base === undefined && current !== undefined) {
      return reject(current);
    }
    const merged = threeWayMergeSettingsStore(entry.base, current, rawValue, comparableIncoming);
    const revKey = usedReadRev!;
    return {
      value: merged,
      rejected: false,
      mergedConcurrent: true,
      commit: (finalValue) => {
        recordSnapshot(finalValue);
        // sender 内存里仍是自己刚写的那份状态，尚未重读合并后的新态；保留旧 effectiveRev 直到重读
        upsertSenderBase(sender.id, revKey, {
          base: cloneValue(comparableIncoming),
          effectiveRev: entry.effectiveRev,
        });
      },
    };
  }

  return {
    bootRev,
    currentSettingsRev,
    syncCurrentSettings,
    noteSettingsRead,
    mergeSettingsWrite,
  };
}

const defaultSync = createSettingsSync();
export const currentSettingsRev = defaultSync.currentSettingsRev;
export const syncCurrentSettings = defaultSync.syncCurrentSettings;
export const noteSettingsRead = defaultSync.noteSettingsRead;
export const mergeSettingsWrite = defaultSync.mergeSettingsWrite;
