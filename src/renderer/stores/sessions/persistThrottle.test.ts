import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installSessionGlobals,
  loadSessionModules,
  resetSessionHarness,
  sessionsModule,
} from './index.testUtils';

installSessionGlobals();

type Saved = { state: { conversations: Record<string, Record<string, unknown>> } };

describe('会话表落盘：流式元数据不再每次整表写回', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });
  beforeEach(async () => {
    await resetSessionHarness();
  });
  afterEach(async () => {
    const { flushElectronPersist } = await import('@/stores/settings/storage');
    await flushElectronPersist();
    vi.useRealTimers();
  });

  it('运行中只变活跃时刻 / 计时 / 用量 / 占用：60 秒内至多几次写回；改名 1 秒内写回并带上最新元数据', async () => {
    const store = sessionsModule.useSessionsStore;
    const storage = store.persist.getOptions().storage!;
    await storage.getItem('enso-conversations');
    const writeKey = vi.mocked(window.electronAPI.settings.writeKey);
    const touch = (fields: Record<string, unknown>) =>
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, messages: [], ...fields },
        },
      }));
    const saved = () =>
      writeKey.mock.calls.filter(([name]) => name === 'enso-conversations').map(([, v]) => v);

    vi.useFakeTimers();
    touch({ title: '起点' });
    await vi.advanceTimersByTimeAsync(5_000);
    writeKey.mockClear();

    for (let tick = 1; tick <= 20; tick++) {
      touch({
        lastActiveAt: 1_000 + tick,
        activeMs: tick * 100,
        usageTotals: { input: tick, output: tick, cost: tick / 10 },
        occupancy: { usedTokens: tick * 1000, buckets: {} },
      });
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(saved().length).toBeLessThanOrEqual(3);

    touch({ title: '改名' });
    await vi.advanceTimersByTimeAsync(1_100);
    expect((saved().at(-1) as Saved).state.conversations.parent).toMatchObject({
      title: '改名',
      lastActiveAt: 1_020,
      activeMs: 2_000,
      usageTotals: { input: 20 },
    });
  });

  it('归档不等慢窗口，立即写回', async () => {
    const store = sessionsModule.useSessionsStore;
    const storage = store.persist.getOptions().storage!;
    await storage.getItem('enso-conversations');
    const writeKey = vi.mocked(window.electronAPI.settings.writeKey);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(5_000);
    writeKey.mockClear();

    store.getState().toggleArchiveConversation('parent');
    await vi.advanceTimersByTimeAsync(1_100);
    const last = writeKey.mock.calls.filter(([name]) => name === 'enso-conversations').at(-1);
    expect((last?.[1] as Saved | undefined)?.state.conversations.parent).toMatchObject({
      archived: true,
    });
  });
});
