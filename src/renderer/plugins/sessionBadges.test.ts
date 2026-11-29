import type { SessionBadgeView } from '@shared/extensionPlugins/sessionBadges';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/sidePanelDock', () => ({ openSidePanelPluginView: vi.fn() }));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: { getState: () => ({}) } }));

const { applySessionBadges, sessionBadgesOf, startSessionBadgeSync, subscribeSessionBadges } =
  await import('./sessionBadges');

const badge = (text: string): SessionBadgeView => ({
  pluginId: 'a.b',
  id: 'pr',
  text,
  tone: 'neutral',
  tooltip: 'A · PR',
});

afterEach(() => applySessionBadges({}));

describe('会话徽标 store', () => {
  it('只通知内容变了或被清空的会话', () => {
    applySessionBadges({ s1: [badge('1')], s2: [badge('2')] });
    const s1 = vi.fn();
    const s2 = vi.fn();
    const s3 = vi.fn();
    subscribeSessionBadges('s1', s1);
    subscribeSessionBadges('s2', s2);
    subscribeSessionBadges('s3', s3);

    applySessionBadges({ s1: [badge('1')], s2: [badge('22')] });
    expect([s1.mock.calls.length, s2.mock.calls.length, s3.mock.calls.length]).toEqual([0, 1, 0]);
    const before = sessionBadgesOf('s1');

    applySessionBadges({ s1: [badge('1')], s3: [badge('3')] });
    expect([s1.mock.calls.length, s2.mock.calls.length, s3.mock.calls.length]).toEqual([0, 2, 1]);
    expect(sessionBadgesOf('s1')).toBe(before);
    expect(sessionBadgesOf('s2')).toEqual([]);
    expect(sessionBadgesOf('s3')).toEqual([badge('3')]);
  });

  it('空数组等同没有徽标；没有徽标时快照引用稳定', () => {
    const listener = vi.fn();
    subscribeSessionBadges('s1', listener);
    applySessionBadges({ s1: [] });
    expect(listener).not.toHaveBeenCalled();
    expect(sessionBadgesOf('s1')).toBe(sessionBadgesOf('nope'));
  });

  it('取消订阅后不再通知', () => {
    const listener = vi.fn();
    const off = subscribeSessionBadges('s1', listener);
    off();
    applySessionBadges({ s1: [badge('1')] });
    expect(listener).not.toHaveBeenCalled();
  });

  it('同步：推送先到时不用取回的旧快照；停止时清空', async () => {
    let push: (snapshot: Record<string, SessionBadgeView[]>) => void = () => {};
    let resolveFetch: (snapshot: Record<string, SessionBadgeView[]>) => void = () => {};
    const stop = startSessionBadgeSync({
      sessionBadges: () => new Promise((resolve) => (resolveFetch = resolve)),
      onSessionBadges: (callback) => {
        push = callback;
        return () => (push = () => {});
      },
    });
    push({ s1: [badge('new')] });
    resolveFetch({ s1: [badge('old')] });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionBadgesOf('s1')).toEqual([badge('new')]);
    stop();
    expect(sessionBadgesOf('s1')).toEqual([]);
  });
});
