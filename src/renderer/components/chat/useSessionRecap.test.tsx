// @vitest-environment jsdom
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_RECAP_IDLE_THRESHOLD_MS,
  type SessionRecapActivitySnapshot,
  type SessionRecapBannerState,
  type UseSessionRecapOptions,
  useSessionRecap,
} from './useSessionRecap';

const BASE_TIME = Date.parse('2026-06-15T10:00:00.000Z');

describe('useSessionRecap（仅展示横幅、5 分钟静默门控、不写 transcript）', () => {
  let root: Root;
  let container: HTMLElement;
  let latestState: SessionRecapBannerState | null = null;

  function Harness(props: UseSessionRecapOptions) {
    latestState = useSessionRecap(props);
    return createElement(
      'div',
      { 'data-testid': 'banner' },
      latestState.recap ?? (latestState.loading ? 'loading' : '')
    );
  }

  beforeEach(() => {
    latestState = null;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = window.document as unknown as Document;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  };

  it('静默不足 5 分钟时不发起请求', async () => {
    const requestRecap = vi.fn(async () => ({ ok: true, recap: 'Should not show' }));
    act(() => {
      root.render(
        createElement(Harness, {
          sessionId: 's-1',
          lastActivityAt: BASE_TIME,
          recentActivity: [{ role: 'assistant', text: 'Done' }],
          activityVersion: 2,
          now: () => BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS - 1_000,
          requestRecap,
        })
      );
    });
    await flush();
    expect(requestRecap).not.toHaveBeenCalled();
    expect(latestState?.recap).toBeNull();
    expect(latestState?.displayOnly).toBe(true);
  });

  it('静默满 5 分钟且含近期助手活动时展示临时横幅，dismiss 或新消息到来即清空，且不修改消息列表', async () => {
    const requestRecap = vi.fn(async () => ({
      ok: true,
      recap: 'Finished refactoring retry queue and all tests passed.',
      displayOnly: true as const,
      persistedToTranscript: false as const,
    }));
    const abortRecap = vi.fn();
    const messages: SessionRecapActivitySnapshot[] = [
      { role: 'user', text: 'Refactor retry queue' },
      { role: 'assistant', text: 'Refactored retry queue and ran unit tests.' },
    ];
    const snapshot = JSON.stringify(messages);

    act(() => {
      root.render(
        createElement(Harness, {
          sessionId: 's-1',
          lastActivityAt: BASE_TIME,
          recentActivity: messages,
          activityVersion: 2,
          now: () => BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 10_000,
          requestRecap,
          abortRecap,
        })
      );
    });
    await flush();

    expect(requestRecap).toHaveBeenCalledTimes(1);
    expect(latestState?.recap).toBe('Finished refactoring retry queue and all tests passed.');
    expect(latestState?.displayOnly).toBe(true);
    expect(JSON.stringify(messages)).toBe(snapshot);

    // 手动关闭横幅
    act(() => latestState?.dismiss());
    expect(latestState?.recap).toBeNull();
    expect(abortRecap).toHaveBeenCalledWith('s-1');

    // 新消息推进 activityVersion 后不残留旧横幅，且不再对刚活跃的会话发起请求
    act(() => {
      root.render(
        createElement(Harness, {
          sessionId: 's-1',
          lastActivityAt: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 15_000,
          recentActivity: [...messages, { role: 'user', text: 'Now ship it' }],
          activityVersion: 3,
          now: () => BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 16_000,
          requestRecap,
          abortRecap,
        })
      );
    });
    await flush();
    expect(requestRecap).toHaveBeenCalledTimes(1);
    expect(latestState?.recap).toBeNull();
  });
});
