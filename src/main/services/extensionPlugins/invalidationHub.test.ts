import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatInvalidationViewKey,
  type InvalidationPayload,
  PluginInvalidationHub,
} from './invalidationHub';

describe('PluginInvalidationHub', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('按 (pluginId, viewId) 防抖合并失效通知并推进单调 cursor', () => {
    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 100,
      onNotify: (payload) => received.push(payload),
    });

    const key = { pluginId: 'com.acme.git', viewId: 'status' };
    expect(hub.invalidate(key, ['branches', 'commits'])).toBe(1);
    vi.advanceTimersByTime(60);
    expect(hub.invalidate(key, ['commits', 'tags'])).toBe(2);
    vi.advanceTimersByTime(60);
    expect(received).toHaveLength(0);

    vi.advanceTimersByTime(40);
    expect(received).toEqual([
      {
        pluginId: 'com.acme.git',
        viewId: 'status',
        cursor: 2,
        scopes: ['branches', 'commits', 'tags'],
        coalescedCount: 2,
      },
    ]);

    // 下一轮继续沿单调递增 cursor 推进
    expect(hub.invalidate(key, 'stash')).toBe(3);
    vi.advanceTimersByTime(100);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({
      pluginId: 'com.acme.git',
      viewId: 'status',
      cursor: 3,
      scopes: ['stash'],
      coalescedCount: 1,
    });

    hub.dispose();
  });

  it('不同 (pluginId, viewId) 彼此隔离，且 key 序列化避免分隔符碰撞', () => {
    expect(formatInvalidationViewKey({ pluginId: 'a:b', viewId: 'c' })).not.toBe(
      formatInvalidationViewKey({ pluginId: 'a', viewId: 'b:c' })
    );

    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 50,
      onNotify: (payload) => received.push(payload),
    });

    const viewA = { pluginId: 'com.acme.a', viewId: 'main' };
    const viewB = { pluginId: 'com.acme.a', viewId: 'detail' };

    expect(hub.invalidate(viewA, 'list')).toBe(1);
    expect(hub.invalidate(viewB, 'meta')).toBe(1);
    expect(hub.invalidate(viewA, 'summary')).toBe(2);

    vi.advanceTimersByTime(50);
    // viewA 第二次 invalidate 重置了自身防抖定时器，因此 viewB 先触发、viewA 合并后触发
    expect(received).toEqual([
      {
        pluginId: 'com.acme.a',
        viewId: 'detail',
        cursor: 1,
        scopes: ['meta'],
        coalescedCount: 1,
      },
      {
        pluginId: 'com.acme.a',
        viewId: 'main',
        cursor: 2,
        scopes: ['list', 'summary'],
        coalescedCount: 2,
      },
    ]);

    hub.dispose();
  });

  it('setVisible(key, false) 暂停推送并累积变更；恢复可见时一次性合并补发', () => {
    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 100,
      onNotify: (payload) => received.push(payload),
    });

    const key = { pluginId: 'com.acme.ci', viewId: 'runs' };

    // 可见时先触发一次失效，在防抖窗口内切换为隐藏，应取消待发定时器
    expect(hub.invalidate(key, 'jobs')).toBe(1);
    expect(hub.setVisible(key, false)).toBe(false);

    vi.advanceTimersByTime(500);
    expect(received).toHaveLength(0);

    // 隐藏期间持续累积 scope 与推进 cursor，绝不触发后台推送
    expect(hub.invalidate(key, ['logs', 'jobs'])).toBe(2);
    expect(hub.invalidate(key, 'artifacts')).toBe(3);
    vi.advanceTimersByTime(1000);
    expect(received).toHaveLength(0);

    expect(hub.getState(key)).toEqual({
      pluginId: 'com.acme.ci',
      viewId: 'runs',
      visible: false,
      cursor: 3,
      deliveredCursor: 0,
      pendingScopes: ['jobs', 'logs', 'artifacts'],
      coalescedCount: 3,
      hasPending: true,
    });

    // 恢复可见时一次性合并补发
    expect(hub.setVisible(key, true)).toBe(true);
    expect(received).toEqual([
      {
        pluginId: 'com.acme.ci',
        viewId: 'runs',
        cursor: 3,
        scopes: ['jobs', 'logs', 'artifacts'],
        coalescedCount: 3,
      },
    ]);

    // 再次隐藏后无变更再切回可见，不应触发多余推送
    expect(hub.setVisible(key, false)).toBe(false);
    expect(hub.setVisible(key, true)).toBe(false);
    expect(received).toHaveLength(1);

    hub.dispose();
  });

  it('支持 defaultVisible=false 初始隐藏视图，以及通配符与 scope 上限折叠', () => {
    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 50,
      defaultVisible: false,
      maxScopesPerView: 2,
      onNotify: (payload) => received.push(payload),
    });

    const key = { pluginId: 'com.acme.metrics', viewId: 'panel' };
    hub.invalidate(key, 's1');
    hub.invalidate(key, 's2');
    hub.invalidate(key, 's3'); // 超过 maxScopesPerView=2，折叠为 ['*']

    vi.advanceTimersByTime(200);
    expect(received).toHaveLength(0);

    expect(hub.setVisible(key, true)).toBe(true);
    expect(received).toEqual([
      {
        pluginId: 'com.acme.metrics',
        viewId: 'panel',
        cursor: 3,
        scopes: ['*'],
        coalescedCount: 3,
      },
    ]);

    // 缺省或空白 scopes 归一化为 ['*']
    hub.invalidate(key, ['  ', '']);
    vi.advanceTimersByTime(50);
    expect(received[1]?.scopes).toEqual(['*']);

    hub.dispose();
  });

  it('防抖定时器调用 .unref() 避免阻塞进程退出', () => {
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number
    ) => {
      const handle = realSetTimeout(fn, ms);
      (handle as unknown as { unref?: () => unknown }).unref = unrefSpy;
      return handle;
    }) as typeof setTimeout);

    const hub = new PluginInvalidationHub({
      debounceMs: 80,
      onNotify: () => {},
    });

    hub.invalidate({ pluginId: 'com.acme.a', viewId: 'v1' }, 'x');
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    hub.dispose();
  });

  it('回调内重入 invalidate 不会丢失下一批变更', () => {
    const received: InvalidationPayload[] = [];
    const key = { pluginId: 'com.acme.reentrant', viewId: 'v1' };
    let reentered = false;
    const hub = new PluginInvalidationHub({
      debounceMs: 50,
      onNotify: (payload) => {
        received.push(payload);
        if (!reentered) {
          reentered = true;
          hub.invalidate(key, 'follow-up');
        }
      },
    });

    hub.invalidate(key, 'first');
    vi.advanceTimersByTime(50);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ cursor: 1, scopes: ['first'], coalescedCount: 1 });

    vi.advanceTimersByTime(50);
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ cursor: 2, scopes: ['follow-up'], coalescedCount: 1 });

    hub.dispose();
  });

  it('forgetView / forgetPlugin / dispose 清理定时器并防止泄漏与后续派发', () => {
    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 100,
      onNotify: (payload) => received.push(payload),
    });

    const a1 = { pluginId: 'com.acme.a', viewId: 'v1' };
    const a2 = { pluginId: 'com.acme.a', viewId: 'v2' };
    const b1 = { pluginId: 'com.acme.b', viewId: 'v1' };

    hub.invalidate(a1, 'x');
    hub.invalidate(a2, 'y');
    hub.invalidate(b1, 'z');

    hub.forgetView(a1);
    hub.forgetPlugin('com.acme.a');
    expect(hub.getState(a1)).toBeUndefined();
    expect(hub.getState(a2)).toBeUndefined();

    hub.dispose();
    expect(hub.isDisposed).toBe(true);
    expect(hub.getState(b1)).toBeUndefined();

    vi.advanceTimersByTime(500);
    expect(received).toHaveLength(0);

    // dispose 后所有写入与切换都是安全空操作
    expect(hub.invalidate(b1, 'after')).toBe(0);
    expect(hub.setVisible(b1, true)).toBe(false);
    expect(hub.flush()).toBe(0);
  });

  it('忽略空 pluginId 或空 viewId 的非法 key', () => {
    const received: InvalidationPayload[] = [];
    const hub = new PluginInvalidationHub({
      debounceMs: 0,
      onNotify: (payload) => received.push(payload),
    });

    expect(hub.invalidate({ pluginId: '', viewId: 'v1' }, 'a')).toBe(0);
    expect(hub.invalidate({ pluginId: 'com.acme.a', viewId: '   ' }, 'a')).toBe(0);
    expect(hub.setVisible({ pluginId: '', viewId: 'v1' }, false)).toBe(false);
    expect(received).toHaveLength(0);

    hub.dispose();
  });
});
