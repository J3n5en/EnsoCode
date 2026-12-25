// @vitest-environment jsdom
import type { InterruptedTurn } from '@shared/exitInterrupt';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  toasts: [] as string[],
  conversations: {} as Record<string, Record<string, unknown>>,
  retryInterrupted: vi.fn(async () => {}),
}));

vi.mock('@/components/ui/toast', () => ({
  addToast: (toast: { title: string }) => void h.toasts.push(toast.title),
}));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: h.t }) }));
vi.mock('@/lib/rendererRole', () => ({ isLeaderRenderer: () => true }));
vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: {
    getState: () => ({ snapshot: { availability: { status: 'ready' } } }),
    subscribe: () => () => {},
  },
}));
vi.mock('@/stores/sessions', () => {
  const getState = () => ({
    conversations: h.conversations,
    retryInterrupted: h.retryInterrupted,
  });
  return {
    useSessionsStore: {
      getState,
      setState: (update: (state: ReturnType<typeof getState>) => Partial<typeof h>) => {
        const next = update(getState());
        if (next.conversations) h.conversations = next.conversations;
      },
      subscribe: () => () => {},
      persist: { hasHydrated: () => true },
    },
  };
});
vi.mock('@/stores/settings', () => ({
  useSettingsStore: { subscribe: () => () => {}, persist: { hasHydrated: () => true } },
}));

import { useRecoverInterruptedTurns } from './useInterruptedSessionRecovery';

function Probe() {
  useRecoverInterruptedTurns({ settleDelayMs: 100 });
  return null;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.t = (key) => key;
  h.toasts = [];
  h.retryInterrupted.mockClear();
  h.conversations = { c1: { id: 'c1', status: 'idle', sessionFile: '/s/c1.jsonl', messages: [] } };
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useRecoverInterruptedTurns', () => {
  it('启动期间界面语言就绪（t 换了引用）不会丢掉中断标记和自动续跑', async () => {
    const turns = Promise.withResolvers<InterruptedTurn[]>();
    let taken = false;
    // Main 只交一次，重复取为空
    const takeInterruptedTurns = vi.fn(() => {
      if (taken) return Promise.resolve([]);
      taken = true;
      return turns.promise;
    });
    vi.stubGlobal('electronAPI', { agent: { takeInterruptedTurns } });

    await act(async () => root.render(<Probe />));
    // 设置水合完成：语言从默认英文变成中文
    h.t = (key) => `zh:${key}`;
    await act(async () => root.render(<Probe />));
    await act(async () => {
      turns.resolve([
        { conversationId: 'c1', exitAt: Date.now() - 1_000, kind: 'quit', unfinishedTools: [] },
      ]);
    });

    expect(h.conversations.c1?.status).toBe('interrupted');
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(h.retryInterrupted).toHaveBeenCalledExactlyOnceWith('c1');
  });
});
