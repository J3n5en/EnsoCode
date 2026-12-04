import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as storageModule from './storage';

const writeKey = vi.fn<(name: string, value: unknown, ackSeq?: number) => Promise<boolean>>();
const read = vi.fn<() => Promise<unknown>>();
const listeners = new Map<string, () => void>();
vi.stubGlobal('window', {
  electronAPI: { settings: { read, writeKey } },
  addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
});

type State = { stable: number; volatile: number };
const SLOW = 30_000;
const FAST = 1_000;
let ack = 1;
// 只有 stable 变了才算实质变化；只改 volatile 的更新可以晚些落盘
const storage = storageModule.createElectronPersistStorage<State>({
  ackSeq: () => ack,
  minIntervalMs: (previous, next) => (previous?.stable === next.stable ? SLOW : FAST),
});
const value = (stable: number, volatile: number) => ({ state: { stable, volatile }, version: 1 });
const sent = () => writeKey.mock.calls.map(([, saved]) => (saved as { state: State }).state);

describe('会话表写入节流', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    writeKey.mockReset();
    writeKey.mockResolvedValue(true);
    ack = 1;
  });
  afterEach(async () => {
    await storageModule.flushElectronPersist();
    vi.useRealTimers();
  });

  it('流式中只改瞬时字段：每 3 秒一次更新，60 秒内不再每次都发 IPC，到期发最新值', async () => {
    storageModule.openPersistWriteGate('volatile');
    await storage.setItem('volatile', value(1, 0));
    for (let tick = 1; tick <= 20; tick++) {
      storage.setItem('volatile', value(1, tick));
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(writeKey.mock.calls.length).toBeLessThanOrEqual(3);
    await vi.advanceTimersByTimeAsync(SLOW);
    expect(sent().at(-1)).toEqual({ stable: 1, volatile: 20 });
  });

  it('实质变化不等慢窗口：1 秒内落盘，并带上积压的瞬时变化', async () => {
    storageModule.openPersistWriteGate('urgent');
    await storage.setItem('urgent', value(1, 0));
    storage.setItem('urgent', value(1, 1));
    await vi.advanceTimersByTimeAsync(200);
    storage.setItem('urgent', value(2, 2));
    await vi.advanceTimersByTimeAsync(FAST);
    expect(sent()).toEqual([
      { stable: 1, volatile: 0 },
      { stable: 2, volatile: 2 },
    ]);
  });

  it('空闲后的第一笔实质变化立即发出，连续操作在 1 秒窗口内合并', async () => {
    storageModule.openPersistWriteGate('leading');
    await storage.setItem('leading', value(1, 0));
    await vi.advanceTimersByTimeAsync(5_000);
    storage.setItem('leading', value(2, 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().at(-1)).toEqual({ stable: 2, volatile: 0 });
    for (let stable = 3; stable <= 10; stable++) storage.setItem('leading', value(stable, 0));
    await vi.advanceTimersByTimeAsync(0);
    expect(writeKey).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FAST);
    expect(writeKey).toHaveBeenCalledTimes(3);
    expect(sent().at(-1)).toEqual({ stable: 10, volatile: 0 });
  });

  it('进托盘 / 更新前 flushElectronPersist 立即写出积压，不等窗口', async () => {
    storageModule.openPersistWriteGate('flush');
    await storage.setItem('flush', value(1, 0));
    storage.setItem('flush', value(1, 9));
    await vi.advanceTimersByTimeAsync(10);
    expect(writeKey).toHaveBeenCalledTimes(1);
    await storageModule.flushElectronPersist();
    expect(sent().at(-1)).toEqual({ stable: 1, volatile: 9 });
  });

  it('刷新 / 关窗卸载页面时写出积压', async () => {
    storageModule.openPersistWriteGate('unload');
    await storage.setItem('unload', value(1, 0));
    storage.setItem('unload', value(1, 5));
    await vi.advanceTimersByTimeAsync(10);
    listeners.get('pagehide')?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().at(-1)).toEqual({ stable: 1, volatile: 5 });
  });

  it('读取不等节流窗口，读到的是写出积压之后的磁盘', async () => {
    storageModule.openPersistWriteGate('read');
    await storage.setItem('read', value(1, 0));
    storage.setItem('read', value(1, 7));
    read.mockResolvedValue({ read: value(1, 7) });
    await expect(storage.getItem('read')).resolves.toEqual(value(1, 7));
    expect(sent().at(-1)).toEqual({ stable: 1, volatile: 7 });
  });

  it('积压期间应用了 Main 补丁：发出的是最新值配最新确认号，删除不等窗口', async () => {
    storageModule.openPersistWriteGate('ack');
    await storage.setItem('ack', value(1, 0));
    storage.setItem('ack', value(1, 1));
    ack = 2;
    storage.setItem('ack', value(1, 2));
    await storageModule.flushElectronPersist();
    expect(writeKey).toHaveBeenLastCalledWith('ack', value(1, 2), 2);
    storage.setItem('ack', value(1, 3));
    await vi.advanceTimersByTimeAsync(10);
    storage.removeItem('ack');
    await vi.advanceTimersByTimeAsync(0);
    expect(writeKey).toHaveBeenLastCalledWith('ack', undefined, 2);
  });
});
